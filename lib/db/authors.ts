import { diffMarks, replayAuthors, type Applied, type Mark, type Saved } from '../subtitles/authors.ts'
import { readCues } from '../subtitles/data.ts'
import type { CueAuthor } from '../../types/comment.ts'
import { query, requireOrg, transaction } from './client.ts'

/**
 * Who last wrote each line, as stored (db/migrations/0027).
 *
 * The rule — what counts as writing, what moves with a cue — is
 * lib/subtitles/authors.ts. This file only reads and writes the rows, inside
 * the caller's transaction where there is one.
 */

type Run = typeof query

/** How far back the history is read for a sequence written before marks were kept. */
const REBUILD_DAYS = 30
// shortcut: only the latest versions in the window are read — each is the whole
// track, a megabyte for a feature in four languages. Lines last changed before
// them get no mark. Raise it, or read the cells in SQL, if that shows.
const REBUILD_VERSIONS = 300
/** Versions fetched per round trip while rebuilding. */
const PAGE = 20

export async function readMarks(run: Run, orgId: string, sequenceId: string): Promise<Mark[]> {
  return run<Mark>(
    `select cue_index, lang, author_id, guest_id, at::text as at
       from cue_authors where org_id = $1 and sequence_id = $2`,
    [requireOrg(orgId), sequenceId],
  )
}

/** Turn the stored marks `prev` into `next`, touching only the cells that differ. */
export async function writeMarks(run: Run, orgId: string, sequenceId: string, prev: Mark[], next: Mark[]): Promise<void> {
  const { gone, added } = diffMarks(prev, next)
  if (gone.length) {
    await run(
      `delete from cue_authors a
        using unnest($3::int[], $4::text[]) as g(cue_index, lang)
        where a.org_id = $1 and a.sequence_id = $2 and a.cue_index = g.cue_index and a.lang = g.lang`,
      [requireOrg(orgId), sequenceId, gone.map(m => m.cue_index), gone.map(m => m.lang)],
    )
  }
  if (added.length) {
    await run(
      `insert into cue_authors (org_id, sequence_id, cue_index, lang, author_id, guest_id, at)
       select $1, $2, m.* from unnest($3::int[], $4::text[], $5::text[], $6::uuid[], $7::timestamptz[]) as m`,
      [
        requireOrg(orgId),
        sequenceId,
        added.map(m => m.cue_index),
        added.map(m => m.lang),
        added.map(m => m.author_id),
        added.map(m => m.guest_id),
        added.map(m => m.at),
      ],
    )
  }
}

/**
 * The marks of a sequence as the editor shows them: a name, whether it is the
 * client, and when.
 *
 * A sequence written before marks were kept gets them read back from its
 * history the first time, once: locked, so two people opening it together do
 * not both rebuild.
 */
export async function listCueAuthors(orgId: string, sequenceId: string): Promise<CueAuthor[]> {
  const [seq] = await query<{ authors_rebuilt: boolean }>(
    `select authors_rebuilt from sequences where org_id = $1 and id = $2`,
    [requireOrg(orgId), sequenceId],
  )
  if (!seq) return []
  if (!seq.authors_rebuilt) await rebuild(orgId, sequenceId)

  const rows = await query<Omit<CueAuthor, 'at'> & { at: Date }>(
    `select a.cue_index, a.lang, a.at, a.guest_id is not null as guest,
            coalesce(u."name", g.name) as name
       from cue_authors a
       left join "user" u on u."id" = a.author_id
       left join review_guests g on g.id = a.guest_id and g.org_id = a.org_id
      where a.org_id = $1 and a.sequence_id = $2`,
    [requireOrg(orgId), sequenceId],
  )
  // A string, so it crosses into the editor the same way from a page and from a route.
  // Somebody gone from the user table has no name to show, so no mark.
  return rows.filter(r => r.name).map(r => ({ ...r, at: r.at.toISOString() }))
}

async function rebuild(orgId: string, sequenceId: string): Promise<void> {
  await transaction(async run => {
    const [seq] = await run<{ authors_rebuilt: boolean; data: unknown }>(
      `select authors_rebuilt, data from sequences where org_id = $1 and id = $2 for update`,
      [requireOrg(orgId), sequenceId],
    )
    if (!seq || seq.authors_rebuilt) return

    // Which versions, newest first, without their tracks.
    const recent = await run<{ id: string; created_at: string; version: number }>(
      `select id, created_at::text as created_at, version from sequence_versions
        where org_id = $1 and sequence_id = $2 and created_at >= now() - make_interval(days => $3)
        order by created_at desc, version desc limit $4`,
      [requireOrg(orgId), sequenceId, REBUILD_DAYS, REBUILD_VERSIONS],
    )
    const ids = recent.map(v => v.id).reverse()
    // What the first of them is compared with: the version just before it, however old.
    const first = recent.at(-1)
    const [baseline] = first
      ? await run<{ data: unknown }>(
          `select data from sequence_versions
            where org_id = $1 and sequence_id = $2
              and (created_at, version) < ($3::timestamptz, $4::int)
            order by created_at desc, version desc limit 1`,
          [requireOrg(orgId), sequenceId, first.created_at, first.version],
        )
      : []
    const applied = await run<Applied>(
      `select cue_index, lang, text, guest_id, applied_at::text as applied_at from review_suggestions
        where org_id = $1 and sequence_id = $2 and applied_at >= now() - make_interval(days => $3)
        order by applied_at`,
      [requireOrg(orgId), sequenceId, REBUILD_DAYS],
    )

    async function* saved(): AsyncGenerator<Saved> {
      for (let i = 0; i < ids.length; i += PAGE) {
        const rows = await run<{ data: unknown; created_by: string | null; guest_id: string | null; created_at: string }>(
          `select data, created_by, guest_id, created_at::text as created_at from sequence_versions
            where org_id = $1 and sequence_id = $2 and id = any($3::uuid[])
            order by created_at, version`,
          [requireOrg(orgId), sequenceId, ids.slice(i, i + PAGE)],
        )
        for (const r of rows) yield { ...r, cues: readCues(r.data) }
      }
    }
    const marks = await replayAuthors(baseline ? readCues(baseline.data) : null, saved(), applied, readCues(seq.data))
    await writeMarks(run, orgId, sequenceId, await readMarks(run, orgId, sequenceId), marks)
    await run(`update sequences set authors_rebuilt = true where org_id = $1 and id = $2`, [requireOrg(orgId), sequenceId])
  })
}
