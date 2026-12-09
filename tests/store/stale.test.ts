import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'

import { sourceKey, staleIn } from '../../lib/subtitles/stale.ts'
import { useSubtitleStore } from '../../store/useSubtitleStore.ts'
import type { Subtitle } from '../../types/subtitle.ts'

/**
 * What makes a translation stale, seen from the editor: the original changes
 * under it, and only a change of words — never a reflow — counts either way.
 */

const cue = (index: number, text: string, extra: Partial<Subtitle> = {}): Subtitle =>
  ({ index, start: '00:00:01,000', end: '00:00:03,000', text, ...extra })

const store = () => useSubtitleStore.getState()
const stale = () => [...staleIn(store().subtitles, store().translations.English)]

beforeEach(() => {
  store().clearAll()
  store().loadSubtitles([cue(1, 'Mi abuelo plantó estas cepas'), cue(2, 'en 1952.')])
  // One translated with a key, one older translation without.
  store().setTranslation('English', [cue(1, 'My grandfather planted these vines', { sourceKey: sourceKey('Mi abuelo plantó estas cepas') }), cue(2, 'in 1952.')])
})

describe('editing the original', () => {
  it('leaves its translation stale, with a key or without one', () => {
    store().updateSource(1, 'Mi padre plantó estas cepas')
    store().updateSource(2, 'en 1953.')
    assert.deepEqual(stale(), [1, 2])
  })

  it('is not stale once the words are back', () => {
    store().updateSource(2, 'en 1953.')
    store().updateSource(2, 'en 1952.')
    assert.deepEqual(stale(), [])
  })

  it('does not count a reflow as an edit', () => {
    store().updateSource(1, 'Mi abuelo plantó\nestas cepas')
    assert.deepEqual(stale(), [])
  })
})

describe('editing the translation', () => {
  it('makes it current with the original as it reads now', () => {
    store().updateSource(1, 'Mi padre plantó estas cepas')
    store().updateSubtitle('English', 1, 'My father planted these vines')
    assert.deepEqual(stale(), [])
  })

  it('but a reflow of it leaves it stale', () => {
    store().updateSource(1, 'Mi padre plantó estas cepas')
    store().updateSubtitle('English', 1, 'My grandfather planted\nthese vines')
    assert.deepEqual(stale(), [1])
  })
})

describe('setCues', () => {
  it('puts regenerated cues in place by number, keeping their timing and the open tab', () => {
    store().switchToTab('source')
    store().retimeSubtitle(1, '00:00:00,500', '00:00:03,000')
    store().setCues('English', [{ index: 1, text: 'My father planted these vines', machine: 'My father planted these vines', sourceKey: sourceKey('x') }])
    const en = store().translations.English
    assert.equal(en[0].text, 'My father planted these vines')
    assert.equal(en[0].start, '00:00:00,500')
    assert.equal(en[1].text, 'in 1952.')
    assert.equal(store().activeTab, 'source')
  })

  it('writes the original too: Claude\'s pass over a transcription, keeping what was heard', () => {
    store().setCues('source', [{ index: 2, text: 'en 1953.', machine: 'en 1953.', heard: 'en 1952.' }])
    assert.deepEqual(store().subtitles[1], cue(2, 'en 1953.', { machine: 'en 1953.', heard: 'en 1952.' }))
    assert.equal(store().subtitles[0].text, 'Mi abuelo plantó estas cepas')
  })
})
