import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { alignText, pairWords, textWords } from '../../lib/subtitles/align.ts'
import type { TimedWord } from '../../lib/subtitles/cues.ts'

/**
 * A transcript somebody already has, timed by what the recogniser heard.
 *
 * The text is the client's and is kept word for word; the alignment only
 * decides when each word is said. Getting it wrong is quiet: every cue still
 * reads correctly, half a sentence early.
 */

/** Words heard at a steady pace from `from`, one every 0.4 s. */
function heard(sentence: string, from = 0, speakerId?: string): TimedWord[] {
  return sentence.split(' ').map((text, i) => ({ text, start: from + i * 0.4, end: from + i * 0.4 + 0.3, speakerId }))
}

describe('the text as words', () => {
  it('keeps punctuation with its word and compares without it', () => {
    const t = textWords('¿Qué tal? Bien — gracias.')
    assert.deepEqual(t.map(w => w.text), ['¿Qué', 'tal?', 'Bien —', 'gracias.'])
    assert.deepEqual(t.map(w => w.key), ['que', 'tal', 'bien', 'gracias'])
  })

  it('takes speakers and timecodes out, and remembers who speaks', () => {
    const t = textWords('JUAN: Hola a todos.\n[00:00:12] María López (00:00:14): Buenos días.\nJuan dijo: vale.')
    assert.deepEqual(t.map(w => w.text), ['Hola', 'a', 'todos.', 'Buenos', 'días.', 'Juan', 'dijo:', 'vale.'])
    assert.deepEqual(t.map(w => w.speaker), ['JUAN', 'JUAN', 'JUAN', 'María López', 'María López', 'María López', 'María López', 'María López'])
  })
})

describe('pairing the text with the speech', () => {
  it('pairs a misheard word with its right spelling', () => {
    const pair = pairWords(['la', 'vina', 'de', 'rioja'], ['la', 'villa', 'de', 'rioja'])
    assert.deepEqual([...pair], [0, 1, 2, 3])
  })

  it('skips what is said before and after the text for free', () => {
    const pair = pairWords(['uno', 'dos'], ['eh', 'bueno', 'uno', 'dos', 'vale'])
    assert.deepEqual([...pair], [2, 3])
  })

  it('leaves a word nobody said unpaired', () => {
    const pair = pairWords(['uno', 'dos', 'tres', 'cuatro'], ['uno', 'tres', 'cuatro'])
    assert.deepEqual([...pair], [0, -1, 1, 2])
  })

  it('still pairs a long text within its band', () => {
    // Long enough that the table is narrowed to a band around the diagonal.
    const words = Array.from({ length: 6_000 }, (_, i) => `w${i}`)
    const pair = pairWords(words, words)
    assert.equal(pair.filter((j, i) => j === i).length, words.length)
  })
})

describe('timing a text by the speech', () => {
  it('keeps the text and takes the timing of what was heard', () => {
    const a = alignText('La viña de Rioja.', heard('la villa de rioja', 10))
    assert.deepEqual(a.words.map(w => w.text), ['La', 'viña', 'de', 'Rioja.'])
    assert.deepEqual(a.words.map(w => w.start), [10, 10.4, 10.8, 11.2])
    assert.equal(a.matched, 3)
    assert.equal(a.unheard, 0)
  })

  it('spreads a word the recogniser missed over the moment around it', () => {
    const a = alignText('uno dos tres', [
      { text: 'uno', start: 0, end: 0.3 },
      { text: 'tres', start: 1, end: 1.3 },
    ])
    assert.equal(a.words[1].text, 'dos')
    assert.ok(a.words[1].start >= 0.3 && a.words[1].end <= 1)
  })

  it('leaves out a stretch of the text nobody says, and counts it', () => {
    const text = 'Empezamos aquí. Este párrafo entero se quedó fuera del montaje final. Y seguimos.'
    const a = alignText(text, heard('empezamos aquí y seguimos'))
    assert.deepEqual(a.words.map(w => w.text), ['Empezamos', 'aquí.', 'Y', 'seguimos.'])
    assert.equal(a.unheard, 9)
  })

  it('takes who speaks from the recogniser, or from the text when it names them', () => {
    const voices = [...heard('hola', 0, 'a'), ...heard('adiós', 1, 'b')]
    assert.deepEqual(alignText('Hola. Adiós.', voices).words.map(w => w.speakerId), ['a', 'b'])
    assert.deepEqual(alignText('ANA: Hola.\nLUIS: Adiós.', voices).words.map(w => w.speakerId), ['ANA', 'LUIS'])
  })

  it('agrees with almost nothing when the text is in another language', () => {
    const a = alignText('Good morning to everybody here', heard('buenos días a todos los presentes'))
    assert.ok(a.matched / a.total < 0.3)
  })
})
