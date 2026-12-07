import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { renumberedSince, reopened, useSubtitleStore } from '../../store/useSubtitleStore.ts'

/**
 * A save or a job that comes back after another sequence was opened must not
 * land in it. They note the epoch when they start; opening or starting a
 * sequence moves it on, and `reopened` is how they find out.
 */

const store = () => useSubtitleStore.getState()

describe('which opening of a sequence this is', () => {
  it('moves on when a sequence is opened or a new one started, and not on a save', () => {
    const start = store().epoch

    store().openSequence({
      id: 'a', name: 'A', version: 3, projectId: 'p', projectName: 'P',
      subtitles: [{ index: 1, start: '00:00:01,000', end: '00:00:02,000', text: 'uno' }], translations: {},
    })
    const opened = store().epoch
    assert.equal(opened, start + 1)
    assert.equal(reopened(start), true)

    // A save of the open sequence is the same opening.
    store().markSaved('a', 'A', 4)
    assert.equal(reopened(opened), false)

    store().newSequence({ id: 'p', name: 'P' })
    assert.equal(reopened(opened), true)
  })
})

describe('whether cue numbers moved under a job', () => {
  const cue = (index: number, at: number, text: string) => ({
    index, start: `00:00:0${at},000`, end: `00:00:0${at + 1},000`, text,
  })

  it('moves on when a split or a deletion renumbers, and back again with undo', () => {
    store().openSequence({
      id: 'b', name: 'B', version: 1, projectId: 'p', projectName: 'P',
      subtitles: [cue(1, 1, 'uno dos'), cue(2, 3, 'tres')], translations: {},
    })
    const start = store().renumbered

    // Text and timing keep every number where it was.
    store().updateSource(2, 'cuatro')
    store().retimeSubtitle(2, '00:00:03,500', '00:00:04,000')
    assert.equal(renumberedSince(start), false)

    store().splitSubtitle(1, 1.5)
    const split = store().renumbered
    assert.equal(renumberedSince(start), true)

    store().undo()
    assert.equal(renumberedSince(split), true, 'taking a split back moves the numbers too')
  })
})
