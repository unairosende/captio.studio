import { createHmac, timingSafeEqual } from 'node:crypto'

import { portalConfig } from '../portalSend.ts'

/**
 * A client of Keweke's portal, vouched for by the portal.
 *
 * The portal shows its client the review of their subtitles inside its own
 * page, in a frame. There the guest cookie does not work — Safari keeps no
 * cookies for another site inside a frame — and asking somebody who has just
 * signed in to the portal for their name again is the confusion this replaces.
 * So the portal signs who they are with the key the two already share
 * (PORTAL_KEY here, CAPTIO_PORTAL_KEY there) and puts it on the frame's URL:
 *
 *   /r/<token>/<sequence>?portal=<p>.<s>
 *   p = base64url(JSON { t: link token, e: email, n: name, x: expiry, unix seconds })
 *   s = base64url(HMAC-SHA256(key, 'portal-guest.' + p))
 *
 * Only on the portal's own organisation's links (PORTAL_ORG_ID): the key
 * vouches for Keweke's clients and nobody else's.
 */

export interface PortalGuest {
  email: string
  name: string
}

/** The portal asks for hours; anything promising more than a day is not trusted. */
const MAX_AHEAD_SECONDS = 24 * 3600
const MAX_NAME = 80
const MAX_EMAIL = 254

const mac = (key: string, p: string) => createHmac('sha256', key).update(`portal-guest.${p}`).digest('base64url')

export function readPortalGuest(
  param: unknown,
  link: { token: string; org_id: string },
  now = Date.now(),
  env: Record<string, string | undefined> = process.env,
): PortalGuest | null {
  const config = portalConfig(env)
  if (!config || link.org_id !== config.orgId || typeof param !== 'string') return null

  const [p, given] = param.split('.')
  if (!p || !given) return null
  const want = Buffer.from(mac(config.key, p))
  const got = Buffer.from(given)
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null

  let claim: Record<string, unknown>
  try {
    claim = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  const seconds = now / 1000
  if (claim?.t !== link.token || typeof claim.x !== 'number' || claim.x < seconds || claim.x > seconds + MAX_AHEAD_SECONDS) {
    return null
  }

  const email = typeof claim.e === 'string' ? claim.e.trim().toLowerCase() : ''
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > MAX_EMAIL) return null
  const name = (typeof claim.n === 'string' ? claim.n.trim().slice(0, MAX_NAME) : '') || email.split('@')[0]
  return { email, name }
}
