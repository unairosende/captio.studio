import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { continuesRound, ROUND_NOTE } from '../../lib/review/protocol.ts'

/**
 * The review says which version «Aplicar feedback» will make before it is
 * pressed. Applying one language and then another within the hour lands in the
 * same version on the server, so the note under the button has to say so.
 */

const NOW = Date.parse('2026-12-13T12:00:00Z')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
const v01 = { milestone: 1, created_by: 'ana', note: 'Antes del feedback', created_at: ago(20) }
const v02 = { milestone: 2, created_by: 'ana', note: `${ROUND_NOTE} · 3 cambios de Maria`, created_at: ago(20) }

describe('a round of feedback applied in several presses', () => {
  it('goes on in the latest version for the same person within the hour', () => {
    assert.equal(continuesRound([v02, v01], 'ana', NOW), true)
  })

  it('does not take v01 for the round: it shares v02’s clock but comes before it', () => {
    assert.equal(continuesRound([v01, v02], 'ana', NOW), true)
  })

  it('starts a new version for someone else, after the hour, or after a save', () => {
    assert.equal(continuesRound([v02, v01], 'luis', NOW), false)
    assert.equal(continuesRound([{ ...v02, created_at: ago(61) }, v01], 'ana', NOW), false)
    const autosave = { milestone: null, created_by: 'ana', note: null, created_at: ago(5) }
    assert.equal(continuesRound([v02, v01, autosave], 'ana', NOW), false)
  })

  it('starts one when the latest numbered version is a restore, or there is none', () => {
    assert.equal(continuesRound([{ ...v02, note: 'Restaurada la v01' }, v01], 'ana', NOW), false)
    assert.equal(continuesRound([], 'ana', NOW), false)
    assert.equal(continuesRound([v02, v01], undefined, NOW), false)
  })
})
