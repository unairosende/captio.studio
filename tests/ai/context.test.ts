import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { neighbours } from '../../lib/ai/context.ts'

const cue = (index: number, text: string) => ({ index, start: '00:00:00,000', end: '00:00:01,000', text })
const track = [cue(1, 'uno'), cue(2, 'dos'), cue(3, ''), cue(4, 'cuatro'), cue(5, 'cinco'), cue(6, 'seis'), cue(7, 'siete'), cue(8, 'ocho')]

describe('neighbours', () => {
  it('takes the closest cues either side of the batch, skipping blanks', () => {
    const { before, after } = neighbours(track, [5, 6], () => undefined)
    assert.deepEqual(before.map(c => c.n), [1, 2, 4])
    assert.deepEqual(after.map(c => c.n), [7, 8])
  })

  it('carries a translation only where one is known, and only before the batch', () => {
    const done = new Map([[4, 'four'], [7, 'seven']])
    const { before, after } = neighbours(track, [5, 6], n => done.get(n))
    assert.deepEqual(before.at(-1), { n: 4, source: 'cuatro', translation: 'four' })
    assert.deepEqual(before[0], { n: 1, source: 'uno' })
    assert.deepEqual(after[0], { n: 7, source: 'siete' })
  })

  it('has nothing to show at the edges of the track', () => {
    assert.deepEqual(neighbours(track, [1, 2], () => undefined).before, [])
    assert.deepEqual(neighbours(track, [8], () => undefined).after, [])
  })
})
