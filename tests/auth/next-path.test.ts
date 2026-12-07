import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { sameSitePath } from '../../lib/site.ts'

/**
 * Where the login sends someone afterwards comes from the address bar, so it
 * is whatever a crafted link says. Each case here once passed a prefix test.
 */
describe('the page a login returns to', () => {
  it('keeps a path on this site, query and all', () => {
    assert.equal(sameSitePath('/accept-invitation/abc?x=1', '/dashboard'), '/accept-invitation/abc?x=1')
  })

  it('refuses every way of naming another host', () => {
    for (const raw of ['//evil.com', '/\\evil.com', '/\t/evil.com', 'https://evil.com', 'javascript:alert(1)', '']) {
      assert.equal(sameSitePath(raw, '/dashboard'), '/dashboard', JSON.stringify(raw))
    }
  })
})
