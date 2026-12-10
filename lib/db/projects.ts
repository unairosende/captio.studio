import { randomUUID } from 'node:crypto'

import type { GlossaryEntry } from '../ai/prompt.ts'
import { learnedKey, mergeLearned, type LearnedTerm } from '../subtitles/learned.ts'
import { isUuid, query, queryOne, requireOrg, transaction } from './client.ts'

/**
 * A project: the job, not the track.
 *
 * Until migration 0007 this name meant one subtitle track, and a customer's
 * list of "projects" was a flat pile of them with the grouping living in their
 * filenames. A feature arrives in reels, a series in episodes; what those share
 * is a client, a deadline and a vocabulary. The track is now a sequence — see
 * lib/db/sequences.ts — and this is the thing that holds them.
 *
 * Deliberately thin. It owns a name and the terminology and nothing else:
 * source and target languages stay on the sequence, because a project is
 * routinely a film plus its trailer, and the trailer is not always cut for the
 * same markets.
 */

export interface ProjectRow {
  id: string
  org_id: string
  name: string
  /**
   * Terms every sequence in this project must respect.
   *
   * Here rather than on the sequence because it is the reason to group work at
   * all: a character's name has to survive from reel one to reel six, and
   * re-typing it per reel is how it stops surviving.
   */
  glossary: GlossaryEntry[]
  /** Who the job is for, whose glossary it inherits. Optional — see lib/db/clients.ts. */
  client_id: string | null
  /** Variant suggestions somebody declined, by `suggestionKey`. See db/migrations/0015. */
  dismissed_variants: string[]
  created_by: string | null
  created_at: string
  updated_at: string
}

/** What a list needs in order to draw a project without opening it. */
export type ProjectSummary = ProjectRow & {
  client_name: string | null
  sequence_count: number
  /** Cues across every sequence, counted in the database rather than shipped. */
  cue_count: number
  /** Every target language any of its sequences has, sorted. */
  target_langs: string[]
  /** Every source language its sequences were transcribed from, sorted; 'Auto-detect' included as stored. */
  source_langs: string[]
  /** Across its sequences: comments not resolved plus proposals not applied (see lib/db/sequences.ts). */
  review_open: number
  /** Across its sequences: comments resolved plus proposals applied. */
  review_done: number
  /**
   * When anybody last touched anything inside.
   *
   * The project row's own `updated_at` only moves when its name or glossary
   * changes, so ordering a list by that would sink a project somebody worked in
   * all afternoon beneath one that was renamed last week.
   */
  last_activity: string
}

/**
 * Aggregates over the sequences inside, as two separate lateral joins.
 *
 * They cannot be one. The languages need `unnest`, which multiplies a sequence
 * into one row per language — and a `count` or `sum` computed alongside it would
 * then count a three-language sequence three times.
 *
 * The `where p.org_id = $1` is part of the fragment rather than something each
 * caller appends. A fragment that is only safe once its caller remembers to
 * scope it is the exact shape of the bug tests/tenancy/scoping.test.ts exists to
 * refuse — and that test reads this text, so writing it the other way fails the
 * build rather than leaking quietly.
 */
/**
 * Cues in one sequences row, guarded.
 *
 * The same expression as in lib/db/sequences.ts and for the same reason:
 * `jsonb_array_length` raises on anything that is not an array, and `data` is
 * free-form, so one odd row would take the whole listing down.
 *
 * A named constant rather than written inline because the type comparison reads
 * as a string literal in SQL, and tests/tenancy/scoping.test.ts refuses those
 * inside a statement — rightly, since it cannot tell a type name from a value
 * somebody forgot to parameterise.
 */
const CUE_COUNT = `coalesce(sum(case
               when jsonb_typeof(data -> 'subtitles') = 'array'
                 then jsonb_array_length(data -> 'subtitles')
               else 0
             end), 0)::int`

const SUMMARY = `
  select p.id, p.org_id, p.name, p.glossary, p.client_id, p.dismissed_variants,
         p.created_by, p.created_at, p.updated_at,
         c.name                          as client_name,
         coalesce(s.sequence_count, 0)   as sequence_count,
         coalesce(s.cue_count, 0)        as cue_count,
         coalesce(l.target_langs, '{}')  as target_langs,
         coalesce(s.source_langs, '{}')  as source_langs,
         cm.review_open + rs.review_open as review_open,
         cm.review_done + rs.review_done as review_done,
         greatest(p.updated_at, s.last_activity) as last_activity
    from projects p
    left join clients c on c.id = p.client_id and c.org_id = p.org_id
    left join lateral (
      select count(*)::int as sequence_count,
             ${CUE_COUNT} as cue_count,
             max(updated_at) as last_activity,
             array_agg(distinct source_lang order by source_lang) filter (where source_lang is not null) as source_langs
        from sequences
       where project_id = p.id
    ) s on true
    left join lateral (
      select (count(*) filter (where not cm.resolved))::int as review_open,
             (count(*) filter (where cm.resolved))::int     as review_done
        from comments cm join sequences sq on sq.id = cm.sequence_id
       where sq.project_id = p.id and cm.org_id = p.org_id
    ) cm on true
    left join lateral (
      select (count(*) filter (where rv.applied_at is null))::int     as review_open,
             (count(*) filter (where rv.applied_at is not null))::int as review_done
        from review_suggestions rv join sequences sq on sq.id = rv.sequence_id
       where sq.project_id = p.id and rv.org_id = p.org_id
    ) rs on true
    left join lateral (
      select array_agg(distinct lang order by lang) as target_langs
        from sequences sq, unnest(sq.target_langs) as lang
       where sq.project_id = p.id
    ) l on true
   where p.org_id = $1`

export async function listProjects(orgId: string): Promise<ProjectSummary[]> {
  // `greatest` ignores nulls, so a project with no sequences in it yet orders by
  // its own timestamp rather than falling off the end of the list.
  return query<ProjectSummary>(
    `${SUMMARY} order by greatest(p.updated_at, s.last_activity) desc`,
    [requireOrg(orgId)],
  )
}

export async function getProject(orgId: string, id: string): Promise<ProjectSummary | null> {
  return queryOne<ProjectSummary>(`${SUMMARY} and p.id = $2`, [requireOrg(orgId), id])
}

export async function createProject(
  orgId: string,
  input: { name: string; glossary?: GlossaryEntry[]; createdBy?: string | null },
): Promise<ProjectRow> {
  const rows = await query<ProjectRow>(
    `insert into projects (org_id, name, glossary, created_by)
     values ($1, $2, $3, $4)
     returning *`,
    [requireOrg(orgId), input.name, JSON.stringify(input.glossary ?? []), input.createdBy ?? null],
  )
  return rows[0]
}

/**
 * Rename a project, replace its glossary, or say which client it is for.
 *
 * No version guard, unlike a sequence. What is stored here is a name and a short
 * list of terms, edited a field at a time by people who see each other's changes
 * on the next load; refusing a save because a colleague added a term thirty
 * seconds ago would be a conflict dialogue over nothing.
 *
 * Returns `null` when it does not exist **or** belongs to another organisation.
 * Callers must not distinguish the two.
 */
export async function updateProject(
  orgId: string,
  id: string,
  patch: { name?: string; glossary?: GlossaryEntry[]; clientId?: string | null; dismissedVariants?: string[] },
): Promise<ProjectRow | null> {
  const sets: string[] = []
  const params: unknown[] = [requireOrg(orgId), id]

  if (patch.name !== undefined) {
    params.push(patch.name)
    sets.push(`name = $${params.length}`)
  }
  if (patch.glossary !== undefined) {
    params.push(JSON.stringify(patch.glossary))
    sets.push(`glossary = $${params.length}`)
  }
  if (patch.dismissedVariants !== undefined) {
    params.push(JSON.stringify(patch.dismissedVariants))
    sets.push(`dismissed_variants = $${params.length}`)
  }
  if (patch.clientId === null) {
    sets.push('client_id = null')
  } else if (patch.clientId !== undefined) {
    // Resolved within the organisation, as sequences resolve their project: an
    // id from somewhere else finds nothing here and leaves the project unassigned.
    params.push(patch.clientId)
    sets.push(`client_id = (select id from clients where id = $${params.length} and org_id = $1)`)
  }

  if (!sets.length) {
    return queryOne<ProjectRow>(`select * from projects where org_id = $1 and id = $2`, [
      requireOrg(orgId),
      id,
    ])
  }

  const rows = await query<ProjectRow>(
    `update projects set ${sets.join(', ')}
      where org_id = $1 and id = $2
      returning *`,
    params,
  )
  return rows[0] ?? null
}

/**
 * What the project has learned from its corrections. See lib/subtitles/learned.ts.
 *
 * Not on `ProjectSummary`, which every project list carries: up to two hundred
 * terms per project are worth reading only where they are used.
 */
export async function getLearned(orgId: string, id: string): Promise<LearnedTerm[]> {
  if (!isUuid(id)) return []
  const row = await queryOne<{ learned: LearnedTerm[] }>(
    `select learned from projects where org_id = $1 and id = $2`,
    [requireOrg(orgId), id],
  )
  return row?.learned ?? []
}

/**
 * New lessons, merged into what the row holds now — read under lock, so two
 * saves learning at once both keep theirs.
 */
export async function addLearned(orgId: string, id: string, fresh: Omit<LearnedTerm, 'at'>[]): Promise<void> {
  if (!fresh.length) return
  await transaction(async run => {
    const [row] = await run<{ learned: LearnedTerm[] }>(
      `select learned from projects where org_id = $1 and id = $2 for update`,
      [requireOrg(orgId), id],
    )
    if (!row) return
    await run(`update projects set learned = $3 where org_id = $1 and id = $2`, [
      requireOrg(orgId),
      id,
      JSON.stringify(mergeLearned(row.learned ?? [], fresh, new Date().toISOString())),
    ])
  })
}

/** One lesson taken back, by `learnedKey`. The list as it stands after, or null for no such project. */
export async function forgetLearned(orgId: string, id: string, key: string): Promise<LearnedTerm[] | null> {
  return transaction(async run => {
    const [row] = await run<{ learned: LearnedTerm[] }>(
      `select learned from projects where org_id = $1 and id = $2 for update`,
      [requireOrg(orgId), id],
    )
    if (!row) return null
    const kept = (row.learned ?? []).filter(t => learnedKey(t) !== key)
    await run(`update projects set learned = $3 where org_id = $1 and id = $2`, [requireOrg(orgId), id, JSON.stringify(kept)])
    return kept
  })
}

/**
 * A copy to start the next job from: the terms (typed and learned), the client, and every
 * sequence as it stands, each with the picture it plays.
 *
 * Not the comments, the review links or the history. Those are conversations
 * about the original, and a client opening the copy's link to find notes on
 * somebody else's cut would be reading the wrong job.
 *
 * The pictures come as `media`: the row each original plays (playableMedia in
 * lib/db/media.ts) and the key its bytes were already copied to. Copying is the
 * caller's, because this is the database and that is the bucket; a row of its
 * own per object is what lets the sweeper and erasure go on deleting by key.
 *
 * Billing comes across as already paid: the copy carries what the original had
 * paid for, so translating it charges nothing new. No charge is written to
 * billed_material, which is what the allowance is summed from, so its minutes
 * are not counted twice — and deleting the original does not give them back.
 *
 * Returns `null` when the project does not exist or belongs to another
 * organisation.
 */
export async function duplicateProject(
  orgId: string,
  id: string,
  name: string,
  createdBy?: string | null,
  media: { id: string; storageKey: string }[] = [],
): Promise<ProjectRow | null> {
  return transaction(async run => {
    const [project] = await run<ProjectRow>(
      `insert into projects (org_id, name, glossary, client_id, dismissed_variants, learned, created_by)
       select org_id, $3, glossary, client_id, dismissed_variants, learned, $4
         from projects where org_id = $1 and id = $2
       returning *`,
      [requireOrg(orgId), id, name, createdBy ?? null],
    )
    if (!project) return null

    // The copies' ids are minted here so each can be paired with its original
    // and take that one's picture along.
    const originals = await run<{ id: string }>(
      `select id from sequences where org_id = $1 and project_id = $2`,
      [requireOrg(orgId), id],
    )
    if (!originals.length) return project
    const from = originals.map(s => s.id)
    const to = from.map(() => randomUUID())

    await run(
      `insert into sequences (id, org_id, project_id, name, source_lang, target_langs, fps, data,
                              created_by, admin_id, billed_seconds, billed_at)
       select pair.copy, s.org_id, $3, s.name, s.source_lang, s.target_langs, s.fps, s.data,
              $4, $4, s.billed_seconds, s.billed_at
         from sequences s
         join unnest($5::uuid[], $6::uuid[]) as pair(original, copy) on pair.original = s.id
        where s.org_id = $1 and s.project_id = $2`,
      [requireOrg(orgId), id, project.id, createdBy ?? null, from, to],
    )

    if (media.length) {
      await run(
        `insert into media (org_id, sequence_id, storage_key, filename, content_type, bytes,
                            duration_seconds, peaks, created_by, billed_seconds, billed_at)
         select m.org_id, pair.copy, k.copy, m.filename, m.content_type, m.bytes,
                m.duration_seconds, m.peaks, m.created_by, m.billed_seconds, m.billed_at
           from media m
           join unnest($2::uuid[], $3::text[]) as k(media, copy) on k.media = m.id
           join unnest($4::uuid[], $5::uuid[]) as pair(original, copy) on pair.original = m.sequence_id
          where m.org_id = $1`,
        [requireOrg(orgId), media.map(m => m.id), media.map(m => m.storageKey), from, to],
      )
    }

    return project
  })
}

/**
 * Delete a project and everything in it.
 *
 * The sequences go with it, and their comments, versions and media rows go with
 * them — `on delete cascade` all the way down. That is the honest semantic for a
 * container, and it is also why whoever calls this has to say out loud how many
 * sequences are about to disappear.
 *
 * The stored media objects are NOT removed here. Only rows go; the bytes need
 * the sweeper — see lib/db/media.ts.
 */
export async function deleteProject(orgId: string, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `delete from projects where org_id = $1 and id = $2 returning id`,
    [requireOrg(orgId), id],
  )
  return rows.length > 0
}
