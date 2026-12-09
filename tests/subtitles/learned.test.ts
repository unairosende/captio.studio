import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { correctionsIn, learnedGlossary, learnedKey, mergeLearned, spellingsLearned } from '../../lib/subtitles/learned.ts'
import type { Subtitle } from '../../lib/subtitles/types.ts'

const cue = (index: number, text: string, machine?: string): Subtitle =>
  ({ index, start: '00:00:01,000', end: '00:00:02,000', text, ...(machine === undefined ? {} : { machine }) })

describe('spellingsLearned', () => {
  const before = { subtitles: [cue(1, 'Bienvenidos a Capccio', 'Bienvenidos a Capccio'), cue(2, 'haber qué pasa', 'haber qué pasa')], translations: {} }

  it('learns a name the save put right, from what the recogniser wrote', () => {
    const after = { subtitles: [cue(1, 'Bienvenidos a Captio', 'Bienvenidos a Capccio'), before.subtitles[1]], translations: {} }
    assert.deepEqual(spellingsLearned(before, after), [{ term: 'Captio', variants: ['Capccio'] }])
  })

  it('leaves a correction without a capital, which is not a name', () => {
    const after = { subtitles: [before.subtitles[0], cue(2, 'a ver qué pasa', 'haber qué pasa')], translations: {} }
    assert.deepEqual(spellingsLearned(before, after), [])
  })

  it('learns nothing a glossary already knows, nor from a line this save did not write', () => {
    const after = { subtitles: [cue(1, 'Bienvenidos a Captio', 'Bienvenidos a Capccio'), before.subtitles[1]], translations: {} }
    assert.deepEqual(spellingsLearned(before, after, [{ term: 'Captio', variants: ['capccio'] }]), [])
    assert.deepEqual(spellingsLearned(after, after), [])
  })
})

describe('correctionsIn', () => {
  const subtitles = [cue(1, 'Esta finca tiene cien años'), cue(2, 'y sigue igual')]
  const before = { subtitles, translations: { English: [cue(1, 'This farm is a hundred years old', 'This farm is a hundred years old'), cue(2, 'and is still the same', 'and is still the same')] } }

  it('finds the translations the save changed from the machine, with the line they translate', () => {
    const after = { subtitles, translations: { English: [cue(1, 'This estate is a hundred years old', 'This farm is a hundred years old'), before.translations.English[1]] } }
    assert.deepEqual(correctionsIn(before, after), [
      { lang: 'English', source: 'Esta finca tiene cien años', machine: 'This farm is a hundred years old', text: 'This estate is a hundred years old' },
    ])
  })

  it('does not count a reflow, nor a line nobody touched', () => {
    const after = { subtitles, translations: { English: [cue(1, 'This farm is a hundred\nyears old', 'This farm is a hundred years old'), before.translations.English[1]] } }
    assert.deepEqual(correctionsIn(before, after), [])
    assert.deepEqual(correctionsIn(before, before), [])
  })
})

describe('mergeLearned', () => {
  const list = [
    { term: 'Captio', variants: ['Capccio'], at: '1' },
    { term: 'finca', lang: 'English', translation: 'farm', at: '1' },
  ]

  it('gathers a spelling\'s variants and replaces a rendering, newest last', () => {
    const out = mergeLearned(list, [{ term: 'captio', variants: ['Cap tío', 'capccio'] }, { term: 'Finca', lang: 'English', translation: 'estate' }], '2')
    assert.deepEqual(out, [
      { term: 'Captio', variants: ['Capccio', 'Cap tío'], at: '2' },
      { term: 'Finca', lang: 'English', translation: 'estate', at: '2' },
    ])
  })

  it('keeps one rendering per language, and forgets the oldest past the limit', () => {
    const out = mergeLearned(list, [{ term: 'finca', lang: 'French', translation: 'domaine' }], '2', 2)
    assert.deepEqual(out.map(learnedKey), ['English:finca', 'French:finca'])
  })
})

describe('learnedGlossary', () => {
  const list = [
    { term: 'Captio', variants: ['Capccio'], at: '1' },
    { term: 'finca', lang: 'English', translation: 'estate', at: '1' },
    { term: 'finca', lang: 'French', translation: 'domaine', at: '1' },
  ]

  it('gives the renderings for one language, or the spellings, marked learned', () => {
    assert.deepEqual(learnedGlossary(list, 'English'), [{ term: 'finca', translation: 'estate', learned: true }])
    assert.deepEqual(learnedGlossary(list), [{ term: 'Captio', variants: ['Capccio'], learned: true }])
  })
})
