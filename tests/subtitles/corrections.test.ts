import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  applyFix,
  correctedTranslations,
  correctionsLike,
  nameFixed,
  recall,
  substitutions,
  suggestVariants,
  suggestionKey,
} from '../../lib/subtitles/corrections.ts'

const cue = (index: number, text: string, machine?: string) => ({
  index,
  start: '00:00:00,000',
  end: '00:00:01,000',
  text,
  ...(machine === undefined ? {} : { machine }),
})

describe('what a person put in place of what the machine wrote', () => {
  it('pairs the words taken out with the words put in', () => {
    assert.deepEqual(substitutions('Hoy con Capccio, en directo', 'Hoy con Captio, en directo'), [
      { from: 'Capccio', to: 'Captio' },
    ])
  })

  it('reads a name the recogniser split in two', () => {
    assert.deepEqual(substitutions('lo hace Cap tío solo', 'lo hace Captio solo'), [{ from: 'Cap tío', to: 'Captio' }])
  })

  it('ignores cuts, additions, case and punctuation', () => {
    assert.deepEqual(substitutions('hoy con Captio y más', 'Hoy con Captio'), [])
    assert.deepEqual(substitutions('con Captio', 'con Captio, claro'), [])
    assert.deepEqual(substitutions('Captio.', 'Captio!'), [])
  })

  it('does not take a rewrite for a misspelling', () => {
    assert.deepEqual(substitutions('Hoy con Capccio y Keweke', 'Hoy con Captio'), [])
  })
})

describe('variants worth suggesting', () => {
  const cues = [
    cue(1, 'Captio subtitula', 'Capccio subtitula'),
    cue(2, 'y Captio traduce', 'y Capccio traduce'),
    cue(3, 'Captio Pro también', 'Capccio también'),
    cue(4, 'una vez Keweke', 'una vez Cuaco'),
    cue(5, 'importado a mano'),
    cue(6, 'sin tocar', 'sin tocar'),
  ]

  it('offers a correction made twice, the more frequent where it went two ways', () => {
    assert.deepEqual(suggestVariants(cues), [{ term: 'Captio', variant: 'Capccio', count: 2 }])
  })

  it('stays quiet about what the glossary already knows, or was dismissed', () => {
    assert.deepEqual(suggestVariants(cues, [{ term: 'Captio', variants: ['capccio'] }]), [])
    assert.deepEqual(suggestVariants(cues, [], [suggestionKey({ term: 'Captio', variant: 'Capccio' })]), [])
  })

  it('takes a single correction when asked for one', () => {
    assert.deepEqual(
      suggestVariants(cues, [], [], 1).map(s => s.term),
      ['Captio', 'Keweke'],
    )
  })
})

describe('the translation memory', () => {
  const subtitles = [cue(1, 'Bienvenidos a la bodega.'), cue(2, 'Reserva de la Familia'), cue(3, '__proto__')]

  it('remembers only the lines somebody corrected, keyed by what they translate', () => {
    const memory = correctedTranslations([
      {
        subtitles,
        translation: [
          cue(1, 'Welcome to the winery.', 'Welcome to the cellar.'),
          cue(2, 'Family Reserve', 'Family Reserve'),
          cue(3, 'proto', 'Proto'),
        ],
      },
    ])
    assert.equal(recall(memory, '  bienvenidos  a la\nbodega. '), 'Welcome to the winery.')
    assert.equal(recall(memory, 'Reserva de la Familia'), undefined)
    assert.equal(recall(memory, '__proto__'), 'proto')
    assert.equal(recall(memory, 'constructor'), undefined)
  })

  it('lets a later correction of the same line win', () => {
    const memory = correctedTranslations([
      { subtitles, translation: [cue(1, 'Welcome to the winery.', 'Welcome to the cellar.')] },
      { subtitles, translation: [cue(1, 'Welcome to our winery.', 'Welcome to the cellar.')] },
    ])
    assert.equal(recall(memory, 'Bienvenidos a la bodega.'), 'Welcome to our winery.')
  })
})

describe('corrections like the lines being translated', () => {
  const memory = {
    'el hielo se rompe antes de que amanezca': 'The ice cracks before dawn.',
    'nadie sale del campamento': 'Nobody leaves camp.',
    'vuelve siempre': 'He always comes back.',
  }

  it('finds a corrected line that shares most of its words', () => {
    assert.deepEqual(correctionsLike(memory)(['El hielo se rompe antes del alba.']), [
      { source: 'el hielo se rompe antes de que amanezca', translation: 'The ice cracks before dawn.' },
    ])
  })

  it('leaves out lines that only share a word, or only the short ones', () => {
    assert.deepEqual(correctionsLike(memory)(['El campamento de verano está lejos de aquí.']), [])
    assert.deepEqual(correctionsLike(memory)(['de la que se']), [])
  })

  it('offers each correction once, closest first, and no more than asked', () => {
    const like = correctionsLike(memory, { limit: 2 })
    const found = like(['Nadie sale del campamento hoy.', 'Vuelve siempre, siempre.', 'Nadie sale del campamento.'])
    assert.deepEqual(found.map(f => f.source), ['nadie sale del campamento', 'vuelve siempre'])
  })

  it('has nothing to offer from an empty memory', () => {
    assert.deepEqual(correctionsLike({})(['El hielo se rompe.']), [])
  })
})

describe('applyFix', () => {
  it('replaces the quoted words and nothing else', () => {
    assert.equal(applyFix('Hi havia\nquatrecentes persones', 'quatrecentes', 'quatre-centes'), 'Hi havia\nquatre-centes persones')
  })

  it('removes words without leaving a double space or an empty line', () => {
    assert.equal(applyFix('Lo embotellamos aquí aquí\nen la bodega', ' aquí', ''), 'Lo embotellamos aquí\nen la bodega')
    assert.equal(applyFix('ya está\nen el 19', 'ya está', ''), 'en el 19')
  })

  it('has nothing to apply once the words are gone', () => {
    assert.equal(applyFix('quatre-centes', 'quatrecentes', 'quatre-centes'), null)
  })

  it('does not apply twice a fix that keeps the quote inside it', () => {
    assert.equal(applyFix('la Reserva de la Familia', 'Reserva', 'Reserva de la Familia'), null)
    assert.equal(applyFix('la Reserva', 'Reserva', 'Reserva de la Familia'), 'la Reserva de la Familia')
  })

  it('treats $ in the fix as text', () => {
    assert.equal(applyFix('cuesta 5', '5', "5 $'"), "cuesta 5 $'")
  })
})

describe('the name one edit put right', () => {
  it('offers a misheard name corrected by hand', () => {
    assert.deepEqual(
      nameFixed('Nosotros somos Quehueque\ny también estamos en Barcelona,', 'Nosotros somos Keweke\ny también estamos en Barcelona,'),
      { from: 'Quehueque', to: 'Keweke' },
    )
  })

  it('keeps quiet about common words and about case alone', () => {
    assert.equal(nameFixed('vamos haber qué pasa', 'vamos a ver qué pasa'), null)
    assert.equal(nameFixed('somos keweke', 'somos Keweke'), null)
  })

  it('leaves alone what the glossary already governs', () => {
    assert.equal(nameFixed('somos Quehueque', 'somos Keweke', [{ term: 'Keweke', variants: ['quehueque'] }]), null)
    // A term changed by hand is a judgement about context, not a misspelling.
    assert.equal(nameFixed('hablamos con Captio', 'hablamos con Kaptio', [{ term: 'Captio' }]), null)
    assert.notEqual(nameFixed('hablamos con Captio', 'hablamos con Kaptio'), null)
  })
})
