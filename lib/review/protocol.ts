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
