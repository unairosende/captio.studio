import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { reopened, useSubtitleStore } from '../../store/useSubtitleStore.ts'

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
