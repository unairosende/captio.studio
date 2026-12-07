import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.BETTER_AUTH_SECRET ||= 'test-secret'

const { readGuestReturn, signGuestReturn } = await import('../../lib/auth/guest-return.ts')

const link = '11111111-1111-4111-8111-111111111111'
const guest = '22222222-2222-4222-8222-222222222222'

describe('the way back for a guest on another device', () => {
  it('opens the guest it was made for, on its own link', () => {
    assert.equal(readGuestReturn(link, signGuestReturn(link, guest)), guest)
  })

  it('opens nothing on another link, once expired, or when altered', () => {
    const token = signGuestReturn(link, guest)
    assert.equal(readGuestReturn('33333333-3333-4333-8333-333333333333', token), null)
    assert.equal(readGuestReturn(link, token, Date.now() + 31 * 60_000), null)
    const [, exp, mac] = token.split('.')
    assert.equal(readGuestReturn(link, `44444444-4444-4444-8444-444444444444.${exp}.${mac}`), null)
    assert.equal(readGuestReturn(link, `${guest}.${Number(exp) + 3600}.${mac}`), null)
    for (const junk of ['', 'x', 'a.b.c', `${guest}..`]) assert.equal(readGuestReturn(link, junk), null)
  })

  it('lives as long as it is asked to: a working day in the portal’s frame', () => {
    const token = signGuestReturn(link, guest, Date.now(), 12 * 3600)
    assert.equal(readGuestReturn(link, token, Date.now() + 11 * 3600_000), guest)
    assert.equal(readGuestReturn(link, token, Date.now() + 13 * 3600_000), null)
  })
})
