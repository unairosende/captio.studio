import { query, queryOne, requireOrg } from './client.ts'

/**
 * A client saying they are done with a sequence: «Enviar revisión».
 *
 * What they correct and comment is saved as they go (suggestions.ts,
 * comments.ts). This is the moment they finish, so the team hears of it once,
 * with what is waiting, rather than guessing from a trickle of saves; and the
 * client sees that it arrived. Pressing it again with nothing new records
 * nothing and tells nobody, so it cannot become a stream of mail.
 */

export interface ReviewState {
  /** When they last sent it; null if never. */
  last: string | null
  /** Whether anything of theirs has changed since then. Always true before the first time. */
  changed: boolean
  /** Their proposals waiting on the sequence now. */
  proposals: number
  /** Their notes since they last sent it — all of them, the first time. */
  comments: number
}

export async function reviewState(orgId: string, sequenceId: string, guestId: string): Promise<ReviewState> {
  const row = await queryOne<{
    last: Date | string | null
    last_proposals: number | null
    proposals: number
    comments: number
    touched: boolean
  }>(
    `select l.created_at as last, l.proposals as last_proposals,
            (select count(*)::int from review_suggestions s
              where s.org_id = $1 and s.sequence_id = $2 and s.guest_id = $3 and s.applied_at is null) as proposals,
            (select count(*)::int from comments c
              where c.org_id = $1 and c.sequence_id = $2 and c.guest_id = $3
                and c.created_at > coalesce(l.created_at, '-infinity')) as comments,
            exists (select 1 from review_suggestions s
              where s.org_id = $1 and s.sequence_id = $2 and s.guest_id = $3 and s.applied_at is null
                and s.updated_at > coalesce(l.created_at, '-infinity')) as touched
       from (select 1) as one
       left join lateral (
         select created_at, proposals from review_submissions
          where org_id = $1 and sequence_id = $2 and guest_id = $3
          order by created_at desc
          limit 1
       ) l on true`,
    [requireOrg(orgId), sequenceId, guestId],
  )
  const last = row?.last ? new Date(row.last).toISOString() : null
  const proposals = row?.proposals ?? 0
  const comments = row?.comments ?? 0
  return {
    last,
    // A proposal withdrawn since is a change too, and only the count shows it.
    changed: !last || Boolean(row?.touched) || comments > 0 || proposals !== row?.last_proposals,
    proposals,
    comments,
  }
}

/** Record that the client sent their review — unless there is nothing new since they last did. */
export async function submitReview(
  orgId: string,
  input: { linkId: string; guestId: string; sequenceId: string },
): Promise<ReviewState & { at: string; repeat: boolean }> {
  const state = await reviewState(orgId, input.sequenceId, input.guestId)
  if (state.last && !state.changed) return { ...state, at: state.last, repeat: true }

  const [row] = await query<{ created_at: Date | string }>(
    `insert into review_submissions (org_id, link_id, guest_id, sequence_id, proposals, comments)
     values ($1, $2, $3, $4, $5, $6)
     returning created_at`,
    [requireOrg(orgId), input.linkId, input.guestId, input.sequenceId, state.proposals, state.comments],
  )
  const at = new Date(row.created_at).toISOString()
  return { ...state, last: at, changed: false, at, repeat: false }
}
