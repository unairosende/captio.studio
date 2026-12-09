import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildTermPrompt, parseTerms } from '../../lib/ai/learn.ts'

const corrections = [
  { lang: 'English', source: 'Esta finca tiene cien años', machine: 'This farm is a hundred years old', text: 'This estate is a hundred years old' },
  { lang: 'English', source: 'Lo dijo Nuka', machine: 'Nuka said it', text: 'Nuka said so' },
]

describe('parseTerms', () => {
  it('keeps a term that is in the line and a rendering the translator wrote', () => {
    const text = '```json\n[{"n":1,"term":"finca","translation":"estate"}]\n```'
    assert.deepEqual(parseTerms(text, corrections), [{ term: 'finca', translation: 'estate' }])
  })

  it('drops what the words do not bear out', () => {
    const text = JSON.stringify([
      // Not in that item's source.
      { n: 1, term: 'viña', translation: 'estate' },
      // Already what the machine wrote: nothing was decided.
      { n: 2, term: 'Nuka', translation: 'Nuka' },
      // No such item.
      { n: 9, term: 'finca', translation: 'estate' },
      // A rewrite, not a term.
      { n: 1, term: 'Esta finca tiene cien años', translation: 'This estate is a hundred years old' },
    ])
    assert.deepEqual(parseTerms(text, corrections), [])
  })

  it('answers nothing to an answer that is not a list', () => {
    assert.deepEqual(parseTerms('No terms here.', corrections), [])
    assert.deepEqual(parseTerms('[{"n":1,', corrections), [])
  })
})

describe('buildTermPrompt', () => {
  it('numbers each correction as one JSON line', () => {
    const p = buildTermPrompt('English', corrections)
    assert.match(p, /into English/)
    assert.match(p, /\{"n":1,"source":"Esta finca tiene cien años","machine":"This farm is a hundred years old","final":"This estate is a hundred years old"\}/)
  })
})
