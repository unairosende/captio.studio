import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { describe, it } from 'node:test'

import { readPortalGuest } from '../../lib/auth/portal-guest.ts'

/**
 * The client Keweke's portal says is in front of the review, signed with the
 * key the two share. Signed here the way the portal does it (api/frameio.js,
 * op revision_abrir), so a change on either side that breaks the contract
 * breaks this.
 */

const key = 'k'.repeat(40)
const env = { PORTAL_SUBTITLES_URL: 'https://clientes.keweke.com/api/frameio', PORTAL_KEY: key, PORTAL_ORG_ID: 'org_keweke' }
const link = { token: 'TETuH-oO5xDNiLni5XnlTxMP_uUKJDzm', org_id: 'org_keweke' }
const now = Date.UTC(2026, 11, 7, 12)

function portal(claim: Record<string, unknown>, withKey = key): string {
  const p = Buffer.from(JSON.stringify(claim), 'utf8').toString('base64url')
  return `${p}.${createHmac('sha256', withKey).update(`portal-guest.${p}`).digest('base64url')}`
}
const claim = (over: Record<string, unknown> = {}) =>
  ({ t: link.token, e: ' Ana@Cliente.com ', n: ' Ana Pérez ', x: now / 1000 + 4 * 3600, ...over })

describe('a client vouched for by the portal', () => {
  it('reads who the portal signed, tidied', () => {
    assert.deepEqual(readPortalGuest(portal(claim()), link, now, env), { email: 'ana@cliente.com', name: 'Ana Pérez' })
  })

  it('names somebody with no name after their address', () => {
    assert.equal(readPortalGuest(portal(claim({ n: '' })), link, now, env)?.name, 'ana')
  })

  it('refuses another link, another key, an altered claim, or an expiry out of range', () => {
    assert.equal(readPortalGuest(portal(claim({ t: 'another-token' })), link, now, env), null)
    assert.equal(readPortalGuest(portal(claim(), 'x'.repeat(40)), link, now, env), null)
    const [, sig] = portal(claim()).split('.')
    const forged = Buffer.from(JSON.stringify(claim({ e: 'boss@keweke.com' }))).toString('base64url')
    assert.equal(readPortalGuest(`${forged}.${sig}`, link, now, env), null)
    assert.equal(readPortalGuest(portal(claim({ x: now / 1000 - 1 })), link, now, env), null)
    assert.equal(readPortalGuest(portal(claim({ x: now / 1000 + 25 * 3600 })), link, now, env), null)
    assert.equal(readPortalGuest(portal(claim({ x: String(now / 1000 + 60) })), link, now, env), null)
  })

  it('refuses what is not an address', () => {
    for (const e of ['', 'ana', 'ana@', 42]) assert.equal(readPortalGuest(portal(claim({ e })), link, now, env), null)
  })

  it('vouches only on the portal’s own organisation, and only with a portal configured', () => {
    assert.equal(readPortalGuest(portal(claim()), { ...link, org_id: 'org_other' }, now, env), null)
    assert.equal(readPortalGuest(portal(claim()), link, now, { ...env, PORTAL_KEY: '' }), null)
    assert.equal(readPortalGuest(portal(claim()), link, now, { ...env, PORTAL_ORG_ID: '' }), null)
  })

  it('ignores anything that is not one', () => {
    for (const junk of [undefined, ['a', 'b'], '', 'x', 'a.b', '.', 'e30.']) {
      assert.equal(readPortalGuest(junk, link, now, env), null)
    }
  })
})
