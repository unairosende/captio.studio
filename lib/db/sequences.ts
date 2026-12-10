import { asMachineWrote, stampAuthors } from '../subtitles/authors.ts'
import { applyTextEdits, readCues, type SequenceCues, type TextEdit } from '../subtitles/data.ts'
import { readMarks, writeMarks } from './authors.ts'
import { isUuid, query, queryOne, requireOrg, transaction } from './client.ts'
import { applyAnchorOps, remapAnchorsByTiming, type AnchorOp } from './comments.ts'
import type { SequenceState } from '../sequence-admin.ts'

/**
 * One subtitle track: cues, their translations, and the timings they share.
 *
 * This is what the schema called a `project` until migration 0007. It is now a
 * sequence, and a project is the thing that holds several of them — a feature
 * and its reels, a series and its episodes. See lib/db/projects.ts.
 */

export interface SequenceRow {
  id: string
  org_id: string
  /** The project it belongs to. Never null: a sequence always lives somewhere. */
  project_id: string
  name: string
  source_lang: string | null
  target_langs: string[]
  fps: string
  data: unknown
  /** Bumped by trigger on every update; the token for optimistic locking. */
  version: number
  created_by: string | null
  /**
   * Who administers it: deletes, renames, drops languages, sends, applies the
   * client's feedback (lib/sequence-admin.ts). Its maker until handed over;
   * null leaves it to the organisation's owners and admins.
   */
  admin_id: string | null
  /** The administrator's name, read with the row; absent where nothing joined it. */
  admin_name?: string | null
  created_at: string
  updated_at: string
}

/** List view never ships `data` — a feature-length sequence is megabytes of JSON. */
export type SequenceSummary = Omit<SequenceRow, 'data'> & {
  /** How many cues it holds, counted in the database rather than shipped. */
  cue_count: number
  /** Comments not yet resolved plus the client's proposals not yet applied: what review left open. */
  review_open: number
  /** Comments resolved plus proposals applied: what review closed. */
  review_done: number
  /** Who wrote a line last, a member or a client (cue_authors); null before anyone has. */
  last_author: string | null
}

/**
 * The size of a sequence, without any of it.
 *
 * Names and dates alone give nobody a way to tell a finished reel from an empty
 * draft opened once by mistake, and the whole point of the columns above is that
 * `data` never leaves Postgres.
 *
 * The type check is not defensive noise. `data` is free-form jsonb — `{}` for a
 * sequence created straight through the API — and `jsonb_array_length` raises on
 * anything that is not an array rather than returning null, so without the guard
 * one such row takes the entire list down with it.
 */
const CUE_COUNT = `case
     when jsonb_typeof(data -> 'subtitles') = 'array' then jsonb_array_length(data -> 'subtitles')
     else 0
   end as cue_count`

/**
 * What review left on a sequence, counted the way the editor paints its cells:
 * open is a comment not resolved or a proposal not applied (orange), done is
 * the rest (green). Counted here so a card can say it without opening anything.
 */
const REVIEW_COUNTS =
  `((select count(*) from comments c
      where c.sequence_id = sequences.id and c.org_id = sequences.org_id and not c.resolved)
  + (select count(*) from review_suggestions r
      where r.sequence_id = sequences.id and r.org_id = sequences.org_id and r.applied_at is null))::int as review_open,
   ((select count(*) from comments c
      where c.sequence_id = sequences.id and c.org_id = sequences.org_id and c.resolved)
  + (select count(*) from review_suggestions r
      where r.sequence_id = sequences.id and r.org_id = sequences.org_id and r.applied_at is not null))::int as review_done,
   (select coalesce(u."name", g."name") from cue_authors a
      left join "user" u on u."id" = a.author_id
      left join review_guests g on g.id = a.guest_id
     where a.sequence_id = sequences.id and a.org_id = sequences.org_id
     order by a.at desc limit 1) as last_author`

const SUMMARY_COLS =
  `id, org_id, project_id, name, source_lang, target_langs, fps, version, created_by,
   admin_id, (select u."name" from "user" u where u."id" = admin_id) as admin_name,
   created_at, updated_at,
   ${CUE_COUNT},
   ${REVIEW_COUNTS}`

/**
 * The sequences in one project.
 *
 * Scoped by organisation as well as by project, though the project is already
 * org-scoped. The redundancy is the bargain 0001 struck for every table: "is
 * this query scoped?" stays a one-column check that a grep or a test can answer,
 * rather than a chain of joins nobody re-reads.
 */
export async function listSequences(orgId: string, projectId: string): Promise<SequenceSummary[]> {
  return query<SequenceSummary>(
    `select ${SUMMARY_COLS} from sequences
      where org_id = $1 and project_id = $2
      order by updated_at desc`,
    [requireOrg(orgId), projectId],
  )
}

/** One track's cues, with when it last changed and the project it belongs to. */
export interface TrackData {
  project_id: string
  updated_at: string
  data: unknown
}

/**
 * Every track whose corrections this project can learn from, oldest first:
 * its own, and those of every other project filed under the same client.
 *
 * The whole `data`, because the terms a client uses are spread over every
 * line anybody corrected. shortcut: reads every cue of every related sequence
 * on each call — fine for dozens of sequences; past that, keep the corrections
 * in a table written on save.
 */
export async function listRelatedTracks(orgId: string, projectId: string): Promise<TrackData[]> {
  return query<TrackData>(
    `select s.project_id, s.updated_at, s.data
       from sequences s
       join projects p on p.id = s.project_id and p.org_id = s.org_id
      where s.org_id = $1
        and (p.id = $2 or p.client_id = (select client_id from projects where org_id = $1 and id = $2))
      order by s.updated_at`,
    [requireOrg(orgId), projectId],
  )
}

/** Everything an organisation has, newest first — for recent work and search. */
export async function listAllSequences(orgId: string, limit = 200): Promise<SequenceSummary[]> {
  return query<SequenceSummary>(
    `select ${SUMMARY_COLS} from sequences
      where org_id = $1
      order by updated_at desc
      limit $2`,
    [requireOrg(orgId), limit],
  )
}

/**
 * The sequences opened from one video in Keweke's portal — its exact version in
 * Frame.io, as `settings.portal.file` keeps it — newest first: /importar opens
 * the one already there instead of starting another.
 *
 * shortcut: reads the `data` of every sequence in the organisation to find the
 * file; an expression index on (org_id, (data->'settings'->'portal'->>'file'))
 * when that gets slow.
 */
export async function findPortalSequences(orgId: string, file: string): Promise<SequenceSummary[]> {
  if (!isUuid(file)) return []
  return query<SequenceSummary>(
    `select ${SUMMARY_COLS} from sequences
      where org_id = $1 and data -> 'settings' -> 'portal' ->> 'file' = $2
      order by updated_at desc`,
    [requireOrg(orgId), file.toLowerCase()],
  )
}

export async function getSequence(orgId: string, id: string): Promise<SequenceRow | null> {
  return queryOne<SequenceRow>(
    `select s.*, u."name" as admin_name
       from sequences s left join "user" u on u."id" = s.admin_id
      where s.org_id = $1 and s.id = $2`,
    [requireOrg(orgId), id],
  )
}

/** The row without its `data`, for callers that need a name and a project rather than the cues. */
export async function getSequenceSummary(orgId: string, id: string): Promise<SequenceSummary | null> {
  if (!isUuid(id)) return null
  return queryOne<SequenceSummary>(
    `select ${SUMMARY_COLS} from sequences where org_id = $1 and id = $2`,
    [requireOrg(orgId), id],
  )
}

/** Whether it is there and the caller's — without shipping megabytes of `data` to find out. */
export async function sequenceExists(orgId: string, id: string): Promise<boolean> {
  if (!isUuid(id)) return false
  const rows = await query<{ id: string }>(
    `select id from sequences where org_id = $1 and id = $2`,
    [requireOrg(orgId), id],
  )
  return rows.length > 0
}

export class UnknownProjectError extends Error {
  readonly status = 404
  constructor() {
    super('Project not found')
    this.name = 'UnknownProjectError'
  }
}

export class ConflictError extends Error {
  constructor() {
    super('Sequence was modified by someone else')
    this.name = 'ConflictError'
  }
}

export async function createSequence(
  orgId: string,
  input: {
    projectId: string
    name: string
    sourceLang?: string | null
    targetLangs?: string[]
    fps?: number
    data?: unknown
    createdBy?: string | null
  },
): Promise<SequenceRow> {
  const rows = await query<SequenceRow>(
    `insert into sequences (org_id, project_id, name, source_lang, target_langs, fps, data, created_by, admin_id)
     select $1, $2, $3, $4, $5, $6, $7, $8, $8
      where exists (select 1 from projects where id = $2 and org_id = $1)
     returning *`,
    [
      requireOrg(orgId),
      input.projectId,
      input.name,
      input.sourceLang ?? null,
      input.targetLangs ?? [],
      input.fps ?? 25,
      JSON.stringify(input.data ?? {}),
      input.createdBy ?? null,
    ],
  )

  // The `where exists` is the tenancy check, and it lives inside the INSERT
  // rather than in a SELECT before it. The foreign key alone would happily
  // accept another organisation's project id, and checking beforehand leaves a
  // gap between the check and the write.
  if (!rows[0]) throw new UnknownProjectError()

  // A first save can already hold lines somebody corrected after the machine
  // wrote them: those are the maker's (lib/subtitles/authors.ts).
  const cues = readCues(input.data)
  const marks = stampAuthors([], asMachineWrote(cues), cues, [], { userId: input.createdBy }, new Date().toISOString())
  if (marks.length) await writeMarks(query, orgId, rows[0].id, [], marks)
  return rows[0]
}

/**
 * Update a sequence, optionally only if nobody else has touched it since.
 *
 * `expectedVersion` makes the check part of the UPDATE rather than a read
 * followed by a write: two editors saving in the same instant can both pass a
 * prior SELECT, but only one can pass this.
 *
 * The token is the integer `version`, not `updated_at`. Timestamps look like
 * they would work and do not: Postgres keeps microseconds, a JavaScript Date
 * keeps milliseconds, so a timestamp sent back by the client never equals the
 * stored one and every save would report a conflict that never happened.
 *
 * Returns `null` when the sequence does not exist **or** belongs to another
 * organisation — callers must not distinguish the two, or the API becomes an
 * oracle for which ids exist.
 */
export async function updateSequence(
  orgId: string,
  id: string,
  patch: {
    name?: string
    sourceLang?: string | null
    targetLangs?: string[]
    fps?: number
    data?: unknown
    /** Moving it to another project, which must belong to the same organisation. */
    projectId?: string
  },
  opts: {
    expectedVersion?: number
    /**
     * The cue splits and deletions this save contains, in the order they were made.
     *
     * They arrive with the save rather than as they happen because the cues
     * themselves are only written here: moving the anchors earlier would leave
     * them describing a renumbering that the editor might still abandon.
     */
    anchorOps?: AnchorOp[]
    /** Who is saving — a user, or a client through a review link. Signs the version. */
    createdBy?: string | null
    guestId?: string | null
    /** What this save was, in the saver's words: "round 2 corrections". */
    note?: string | null
    /**
     * A version being restored: always a version of its own, never folded into
     * the restorer's last ten minutes — that would overwrite the work just
     * before it, which the restore was meant to sit on top of, not erase.
     */
    restore?: boolean
    /**
     * The editor loaded a whole file over the track. Its lines are nobody's,
     * like a restore's: whoever saved did not write them.
     */
    replaced?: boolean
    /**
     * Handed the track before and after a save that wrote cues, once it has
     * committed, with the project it is in. Not for a restore or an imported
     * file: nobody here wrote those lines, so there is nothing to learn from them.
     */
    onCues?: (before: SequenceCues, after: SequenceCues, projectId: string) => void
  } = {},
): Promise<SequenceRow | null> {
  const write = async (run: typeof query): Promise<SequenceRow | null> => {
    const sets: string[] = []
    const params: unknown[] = [requireOrg(orgId), id]

    const push = (col: string, val: unknown) => {
      params.push(val)
      sets.push(`${col} = $${params.length}`)
    }

    if (patch.name !== undefined) push('name', patch.name)
    if (patch.sourceLang !== undefined) push('source_lang', patch.sourceLang)
    if (patch.targetLangs !== undefined) push('target_langs', patch.targetLangs)
    if (patch.fps !== undefined) push('fps', patch.fps)
    if (patch.data !== undefined && opts.restore) {
      // A restore brings back the cues and keeps the rest of what the sequence
      // has now — its settings, the portal video it was opened from — which a
      // version from before they were set would otherwise wipe.
      params.push(JSON.stringify(readCues(patch.data)))
      sets.push(`data = coalesce(data, '{}'::jsonb) || $${params.length}::jsonb`)
    } else if (patch.data !== undefined) push('data', JSON.stringify(patch.data))

    if (patch.projectId !== undefined) {
      // Resolved through a scoped SELECT for the same reason as in
      // createSequence: the foreign key proves the project exists, not that it
      // belongs to the caller. An id from another organisation resolves to null,
      // which the NOT NULL column then refuses outright.
      params.push(patch.projectId)
      sets.push(
        `project_id = (select id from projects where id = $${params.length} and org_id = $1)`,
      )
    }

    if (!sets.length) {
      const existing = await run<SequenceRow>(
        `select * from sequences where org_id = $1 and id = $2`,
        [requireOrg(orgId), id],
      )
      return existing[0] ?? null
    }

    let guard = ''
    if (opts.expectedVersion !== undefined) {
      params.push(opts.expectedVersion)
      guard = ` and version = $${params.length}`
    }

    const rows = await run<SequenceRow>(
      `update sequences set ${sets.join(', ')}
       where org_id = $1 and id = $2${guard}
       returning *`,
      params,
    )

    if (rows.length) return rows[0]

    // No row updated: either it is gone, or someone else saved first.
    const still = await run<{ id: string }>(
      `select id from sequences where org_id = $1 and id = $2`,
      [requireOrg(orgId), id],
    )
    if (opts.expectedVersion !== undefined && still.length) throw new ConflictError()
    return null
  }

  if (!opts.anchorOps?.length && patch.data === undefined) return write(query)

  // Cues and comment anchors are two tables describing the same renumbering.
  // Committing one without the other is the failure this transaction exists for:
  // it leaves every note below the edit quoting a line nobody wrote.
  //
  // The version is recorded in the same transaction for the same reason: a
  // history that can miss the save it describes is not a history.
  // Cast, not annotated: assigned inside the callback, so TypeScript would read it as null below.
  let old = null as SequenceCues | null
  const saved = await transaction(async run => {
    // The track as it was, read under lock: who wrote each line is worked out
    // from what this save changed in it.
    if (patch.data !== undefined) {
      const [row] = await run<{ subtitles: unknown; translations: unknown }>(
        `select data->'subtitles' as subtitles, data->'translations' as translations
           from sequences where org_id = $1 and id = $2 for update`,
        [requireOrg(orgId), id],
      )
      if (row) old = readCues(row)
    }
    const after = patch.data !== undefined ? readCues(patch.data) : null

    // A write that changes how many cues there are and carries no anchor ops
    // (a restored version, «Sobrescribir») renumbered them without saying how;
    // the anchors then follow their cue by timing.
    const renumbered = old && after && !opts.anchorOps?.length && old.subtitles.length !== after.subtitles.length

    const sequence = await write(run)
    if (sequence && opts.anchorOps?.length) await applyAnchorOps(orgId, id, opts.anchorOps, run)
    if (sequence && renumbered) await remapAnchorsByTiming(orgId, id, old!.subtitles, after!.subtitles, run)
    if (sequence && old && after) {
      await recordVersion(run, orgId, id, { userId: opts.createdBy, guestId: opts.guestId }, opts.note, opts.restore)
      const prev = await readMarks(run, orgId, id)
      const by = opts.restore || opts.replaced ? null : { userId: opts.createdBy, guestId: opts.guestId }
      await writeMarks(run, orgId, id, prev, stampAuthors(prev, old, after, opts.anchorOps ?? [], by, new Date().toISOString()))
    }
    return sequence
  })
  if (saved && old && patch.data !== undefined && !opts.restore && !opts.replaced) {
    opts.onCues?.(old, readCues(patch.data), saved.project_id)
  }
  return saved
}

/**
 * Rewrite the text of some cues, and only the text.
 *
 * The one write a client makes. Read-modify-write, guarded by `version`: the
 * expected version is the one the caller saw, or failing that the one just
 * read, so two people rewriting different lines of the same track cannot
 * silently lose each other's — the second gets a conflict and reloads. Every
 * other key in `data` travels through untouched; this function knows about
 * cues and nothing else in the blob.
 */
export async function saveTextEdits(
  orgId: string,
  id: string,
  edits: TextEdit[],
  opts: {
    expectedVersion?: number
    createdBy?: string | null
    guestId?: string | null
    note?: string | null
  } = {},
): Promise<SequenceRow | null> {
  const current = await getSequence(orgId, id)
  if (!current) return null

  const { subtitles, translations } = readCues(current.data)
  // Throws UnknownCueError for a cue or language that is not there; the route
  // turns that into a 400 and nothing has been written.
  const next = applyTextEdits(subtitles, translations, edits)

  return updateSequence(
    orgId,
    id,
    { data: { ...(current.data as Record<string, unknown>), ...next } },
    {
      expectedVersion: opts.expectedVersion ?? current.version,
      createdBy: opts.createdBy,
      guestId: opts.guestId,
      note: opts.note,
    },
  )
}

export async function deleteSequence(orgId: string, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `delete from sequences where org_id = $1 and id = $2 returning id`,
    [requireOrg(orgId), id],
  )
  return rows.length > 0
}

/**
 * What lib/sequence-admin.ts compares a save against, and who administers it —
 * without the cues, which an autosave would otherwise read back every time.
 */
export async function getSequenceState(
  orgId: string,
  id: string,
): Promise<(SequenceState & { admin_id: string | null; admin_name: string | null }) | null> {
  if (!isUuid(id)) return null
  return queryOne(
    `select name, project_id, source_lang, target_langs, fps, admin_id,
            (select u."name" from "user" u where u."id" = admin_id) as admin_name,
            data->'settings' as settings,
            case when jsonb_typeof(data->'translations') = $3
                 then array(select jsonb_object_keys(data->'translations'))
                 else '{}'::text[] end as langs
       from sequences where org_id = $1 and id = $2`,
    [requireOrg(orgId), id, 'object'],
  )
}

/**
 * Hand the sequence to another member of the same organisation.
 *
 * The membership check is inside the UPDATE, so an id from another
 * organisation, or of somebody who has left, changes nothing and answers
 * false. Not an edit: the version trigger ignores admin_id, so whoever has the
 * sequence open keeps saving without a conflict.
 */
export async function setSequenceAdmin(orgId: string, id: string, userId: string): Promise<boolean> {
  if (!isUuid(id)) return false
  const rows = await query<{ id: string }>(
    `update sequences set admin_id = $3
      where org_id = $1 and id = $2
        and exists (select 1 from member m where m."organizationId" = $1 and m."userId" = $3)
     returning id`,
    [requireOrg(orgId), id, userId],
  )
  return rows.length > 0
}

export async function duplicateSequence(
  orgId: string,
  id: string,
  name: string,
  createdBy?: string | null,
): Promise<SequenceRow | null> {
  const rows = await query<SequenceRow>(
    `insert into sequences (org_id, project_id, name, source_lang, target_langs, fps, data, created_by, admin_id)
     select org_id, project_id, $3, source_lang, target_langs, fps, data, $4, $4
       from sequences where org_id = $1 and id = $2
     returning *`,
    [requireOrg(orgId), id, name, createdBy ?? null],
  )
  return rows[0] ?? null
}

// ── History ────────────────────────────────────────────────────────────────

export interface VersionRow {
  id: string
  org_id: string
  sequence_id: string
  data: unknown
  /** The sequence's own counter at the moment of the save — what people call it by. */
  version: number | null
  note: string | null
  /** v01, v02…: the numbers «Aplicar feedback» gives (lib/db/suggestions.ts). Null for an ordinary save. */
  milestone: number | null
  /** Who saved: a user, or a client through a review link. */
  created_by: string | null
  guest_id: string | null
  created_at: string
}

/** A version as the history lists it: who, when, what — never the data. */
export type VersionSummary = Omit<VersionRow, 'data'> & { author_name: string | null }

/**
 * Saves by the same person within this many minutes are one version.
 *
 * A client correcting thirty lines saves thirty times, and a history with
 * thirty entries for one sitting is a log, not a history. The first save of a
 * burst opens the version and the rest overwrite it; somebody else saving, or
 * the same person after a pause, starts the next one.
 */
export const VERSION_BURST_MINUTES = 10

type Run = typeof query
type Saver = { userId?: string | null; guestId?: string | null }

/**
 * Record the sequence as it stands, inside the caller's transaction.
 *
 * Taken from the stored row rather than from anything the caller passes in, so
 * it can never record a state that never existed.
 */
async function recordVersion(
  run: Run,
  orgId: string,
  sequenceId: string,
  by: Saver,
  note?: string | null,
  restore = false,
): Promise<VersionRow | null> {
  const userId = by.userId ?? null
  const guestId = by.guestId ?? null

  const recent = await run<Pick<VersionRow, 'id' | 'created_by' | 'guest_id' | 'milestone'>>(
    `select id, created_by, guest_id, milestone from sequence_versions
      where org_id = $1 and sequence_id = $2
        and created_at > now() - make_interval(mins => $3)
      order by created_at desc
      limit 1`,
    [requireOrg(orgId), sequenceId, VERSION_BURST_MINUTES],
  )

  // An anonymous save (no user, no guest) never continues a burst: with nobody
  // to compare, "the same person" cannot be asserted.
  // Nor does one onto a numbered version: v02 is what feedback made, and a save
  // after it is the next thing, not more of v02.
  const latest = recent[0]
  const sameSaver =
    !restore &&
    latest !== undefined &&
    latest.milestone === null &&
    (userId !== null
      ? latest.created_by === userId && latest.guest_id === null
      : guestId !== null && latest.guest_id === guestId)

  if (sameSaver) {
    const rows = await run<VersionRow>(
      `update sequence_versions v
          set data = s.data, version = s.version, note = coalesce($4, v.note)
         from sequences s
        where v.org_id = $1 and v.id = $3
          and s.org_id = $1 and s.id = $2
        returning v.*`,
      [requireOrg(orgId), sequenceId, latest.id, note ?? null],
    )
    return rows[0] ?? null
  }

  const rows = await run<VersionRow>(
    `insert into sequence_versions (org_id, sequence_id, data, version, created_by, guest_id, note)
     select org_id, id, data, version, $3, $4, $5 from sequences where org_id = $1 and id = $2
     returning *`,
    [requireOrg(orgId), sequenceId, userId, guestId, note ?? null],
  )
  return rows[0] ?? null
}

/** How long every autosaved version is kept before the history is thinned to one a day. */
export const VERSION_KEEP_DAYS = 30

/**
 * Thin out the autosaved history older than VERSION_KEEP_DAYS: of each
 * sequence's unnumbered versions on a given day, only the day's last is kept.
 *
 * Each version is the whole track, a megabyte for a feature in four languages,
 * and a day's editing leaves dozens; kept for ever they outgrow the database
 * plan. A month back, what anybody goes looking for is how a day ended.
 * Numbered versions — v01, v02, what feedback made — are never touched.
 */
export async function pruneVersions(orgId: string): Promise<number> {
  const [row] = await query<{ pruned: number }>(
    `with pruned as (
       delete from sequence_versions v
        where v.org_id = $1
          and v.milestone is null
          and v.created_at < now() - make_interval(days => $2)
          and exists (
            select 1 from sequence_versions later
             where later.org_id = $1
               and later.sequence_id = v.sequence_id
               and later.milestone is null
               and later.created_at::date = v.created_at::date
               and later.created_at > v.created_at
          )
        returning 1
     )
     select count(*)::int as pruned from pruned`,
    [requireOrg(orgId), VERSION_KEEP_DAYS],
  )
  return row?.pruned ?? 0
}

/** Snapshot the sequence as it stands, outside any save. */
export async function snapshotSequence(
  orgId: string,
  sequenceId: string,
  createdBy?: string | null,
  note?: string | null,
): Promise<VersionRow | null> {
  return transaction(run => recordVersion(run, orgId, sequenceId, { userId: createdBy }, note))
}

/**
 * The history as the review lists it: the numbered versions first, one per
 * round of feedback, then the autosaves the team can fall back on.
 *
 * `numberedOnly` for a client: a version is a round, and the autosaves of the
 * team's work in between are not theirs to browse. Numbered ones are never
 * cut off by the limit, however many autosaves pile up after them.
 */
export async function listVersions(
  orgId: string,
  sequenceId: string,
  { limit = 50, numberedOnly = false }: { limit?: number; numberedOnly?: boolean } = {},
): Promise<VersionSummary[]> {
  return query<VersionSummary>(
    `select v.id, v.org_id, v.sequence_id, v.version, v.note, v.milestone, v.created_by, v.guest_id, v.created_at,
            coalesce(u."name", g.name) as author_name
       from sequence_versions v
       left join "user" u on u."id" = v.created_by
       left join review_guests g on g.id = v.guest_id and g.org_id = v.org_id
      where v.org_id = $1 and v.sequence_id = $2
        and ($4::boolean is false or v.milestone is not null)
      -- created_at is the transaction's clock: «Aplicar feedback» writes v01 and
      -- v02 in one, and only the sequence's counter tells them apart.
      order by v.milestone is null, v.created_at desc, v.version desc nulls last
      limit $3`,
    [requireOrg(orgId), sequenceId, limit, numberedOnly],
  )
}

/**
 * One version, with its data.
 *
 * Scoped by sequence as well as by organisation: a guest holds one project, and
 * the sequence in the URL is what keeps a guessed id from opening a version of
 * another one.
 */
export async function getVersion(
  orgId: string,
  sequenceId: string,
  versionId: string,
): Promise<VersionRow | null> {
  if (!isUuid(versionId)) return null
  return queryOne<VersionRow>(
    `select * from sequence_versions where org_id = $1 and sequence_id = $2 and id = $3`,
    [requireOrg(orgId), sequenceId, versionId],
  )
}
