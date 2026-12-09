import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { keyBeforeEdit, sameWords, sourceKey, staleIn } from '../../lib/subtitles/stale.ts'
import type { Subtitle } from '../../lib/subtitles/types.ts'

const cue = (index: number, text: string, extra: Partial<Subtitle> = {}): Subtitle =>
  ({ index, start: '00:00:01,000', end: '00:00:02,000', text, ...extra })

describe('sourceKey', () => {
  it('is the same for the same words however they are laid out', () => {
    assert.equal(sourceKey('Mi abuelo plantó\nestas cepas'), sourceKey('  Mi abuelo  plantó estas cepas '))
    assert.ok(sameWords('a\nb', 'a b'))
  })

  it('changes with the words', () => {
    assert.notEqual(sourceKey('Mi abuelo plantó estas cepas'), sourceKey('Mi padre plantó estas cepas'))
  })
})

describe('staleIn', () => {
  const source = [cue(1, 'uno'), cue(2, 'dos cambiado'), cue(3, 'tres')]

  it('finds the translations written from words the original no longer has', () => {
    const track = [
      cue(1, 'one', { sourceKey: sourceKey('uno') }),
      cue(2, 'two', { sourceKey: sourceKey('dos') }),
      cue(3, 'three'),
    ]
    assert.deepEqual([...staleIn(source, track)], [2])
  })

  it('says nothing about a blank translation, nor one with no key', () => {
    const track = [cue(1, '  ', { sourceKey: sourceKey('otro') }), cue(2, 'two')]
    assert.equal(staleIn(source, track).size, 0)
  })
})

describe('keyBeforeEdit', () => {
  it('gives the old words to the translations that had no key, and only those', () => {
    const translations = {
      English: [cue(1, 'one'), cue(2, 'two')],
      French: [cue(1, 'un', { sourceKey: 'kept' }), cue(2, 'deux')],
    }
    const out = keyBeforeEdit(translations, 1, 'uno')
    assert.equal(out.English[0].sourceKey, sourceKey('uno'))
    assert.equal(out.French[0].sourceKey, 'kept')
    assert.equal(out.English[1].sourceKey, undefined)
  })

  it('hands back the same object when nothing needed a key', () => {
    const translations = { English: [cue(1, 'one', { sourceKey: 'x' }), cue(2, '')] }
    assert.equal(keyBeforeEdit(translations, 1, 'uno'), translations)
    assert.equal(keyBeforeEdit(translations, 2, 'dos'), translations)
  })
})
