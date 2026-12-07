import { createHmac, timingSafeEqual } from 'node:crypto'

import { GUEST_RETURN_EXPIRY_SECONDS } from './expiry.ts'

/**
 * The link mailed to a guest whose address already signs on a review link.
 *
 * Anyone holding the link can type somebody else's address; only its owner
 * can open what is sent there. So an address already on the link gets this
 * instead of the guest row, and nobody writes as another client.
 *
 * Stateless: the guest, the link and an expiry, signed with the auth secret.
 * It works more than once in its half hour, and only ever opens the mailbox
 * owner's own identity on the one link.
 *
 * The same token, with a working day to live, is how a review inside Keweke's
 * portal says who it is on every request (REVIEW_GUEST_HEADER): in the portal's
 * frame the guest cookie is not kept.
 */
function mac(linkId: string, guestId: string, exp: number): string {
  const secret = process.env.BETTER_AUTH_SECRET
  if (!secret) throw new Error('BETTER_AUTH_SECRET is not set')
  return createHmac('sha256', secret).update(`guest-return:${linkId}:${guestId}:${exp}`).digest('base64url')
}

export function signGuestReturn(
  linkId: string,
  guestId: string,
  now = Date.now(),
  lifetime = GUEST_RETURN_EXPIRY_SECONDS,
): string {
  const exp = Math.floor(now / 1000) + lifetime
  return `${guestId}.${exp}.${mac(linkId, guestId, exp)}`
}

/** The guest the token vouches for on this link, or null: forged, for another link, or expired. */
export function readGuestReturn(linkId: string, token: string, now = Date.now()): string | null {
  const [guestId, expRaw, given] = token.split('.')
  const exp = Number(expRaw)
  if (!guestId || !given || !Number.isInteger(exp) || exp * 1000 < now) return null
  const want = Buffer.from(mac(linkId, guestId, exp))
  const got = Buffer.from(given)
  return want.length === got.length && timingSafeEqual(want, got) ? guestId : null
}
