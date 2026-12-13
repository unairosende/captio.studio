/**
 * What the review view and the server agree on, with no imports on purpose:
 * the browser bundle reads this, and `lib/auth/actor.ts` reaches for `pg`.
 */

/** The header a client's browser sends with every request made through a link. */
export const REVIEW_TOKEN_HEADER = 'x-review-token'

/**
 * Who the guest is, where the guest cookie cannot be kept: a review inside
 * Keweke's portal sends this signed guest token instead (lib/auth/guest-return.ts).
 */
export const REVIEW_GUEST_HEADER = 'x-review-guest'

/**
 * Proposals applied in several presses go into one numbered version: the
 * latest save, while it is this person's round of feedback, nothing was saved
 * after it, and it began this recently. Otherwise every line accepted in the
 * editor, or every language applied on its own in the review, would be a v0N.
 */
export const ROUND_MINUTES = 60
export const ROUND_NOTE = 'Feedback aplicado'

interface RoundVersion {
  milestone: number | null
  created_by: string | null
  note: string | null
  created_at: string | Date
}

/**
 * Whether this person's next «Aplicar feedback» adds to the latest numbered
 * version instead of making the next one: the same rule lib/db/suggestions.ts
 * applies in SQL, read here only to say which version it will be.
 */
export function continuesRound(versions: RoundVersion[], userId: string | undefined, now = Date.now()): boolean {
  const at = (v: RoundVersion) => new Date(v.created_at).getTime()
  // v01 and v02 share their transaction's clock: the higher number is the later.
  const latest = versions.reduce<RoundVersion | undefined>(
    (a, v) => (!a || at(v) > at(a) || (at(v) === at(a) && (v.milestone ?? 0) > (a.milestone ?? 0)) ? v : a),
    undefined,
  )
  return !!latest && !!userId
    && (latest.milestone ?? 0) > 1
    && latest.created_by === userId
    && !!latest.note?.startsWith(ROUND_NOTE)
    && now - at(latest) < ROUND_MINUTES * 60_000
}
