import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { cuesFromWords, materialSeconds, type TimedWord } from '../../lib/subtitles/cues.ts'
import { DEFAULT_QC } from '../../lib/subtitles/types.ts'

/**
 * Cue boundaries are the difference between a transcript and subtitles.
 *
 * Everything downstream assumes them: the quality checks, the character
 * budget, the translation batches. Getting them wrong is not a visible crash —
 * it is a file that looks fine until somebody tries to read it on screen.
 */

/** Words at a natural pace, laid end to end from `from`. */
function speak(sentence: string, from: number, speakerId?: string): TimedWord[] {
  let t = from
  return sentence.split(' ').map(text => {
    const start = t
    t += 0.3
    return { text, start, end: t, speakerId }
  })
}

/** SRT back to seconds, spelled out so the test does not lean on the code under test. */
function seconds(srt: string): number {
  const [h, m, rest] = srt.split(':')
  const [s, ms] = rest.split(',')
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000
}

describe('cues from word timings', () => {
  it('returns nothing for nothing', () => {
    assert.deepEqual(cuesFromWords([]), [])
    assert.deepEqual(cuesFromWords([{ text: '  ', start: 0, end: 1 }]), [])
  })

  it('always breaks when the speaker changes', () => {
    // The reason diarisation was asked for. Two voices in one cue is wrong
    // however short the pause between them.
    const words = [
      ...speak('are you ready', 0, 'speaker_0'),
      ...speak('yes go ahead', 0.9, 'speaker_1'),
    ]

    const cues = cuesFromWords(words)

    assert.equal(cues.length, 2)
    assert.equal(cues[0].text, 'are you ready')
    assert.equal(cues[1].text, 'yes go ahead')
  })

  it('breaks on a silence a viewer would notice', () => {
    const words = [...speak('first thought', 0), ...speak('second thought', 5)]

    assert.equal(cuesFromWords(words).length, 2)
  })

  it('does not break on the rhythm of ordinary speech', () => {
    assert.equal(cuesFromWords(speak('one two three four five', 0)).length, 1)
  })

  it('breaks after a finished sentence', () => {
    const words = [
      ...speak('this first sentence is long enough to stand alone.', 0),
      ...speak('and here is the next one', 15.1),
    ]

    const cues = cuesFromWords(words)

    assert.ok(cues.length >= 2)
    assert.match(cues[0].text, /alone\.$/)
  })

  it('keeps a short answer with what follows it', () => {
    // "Yes." on its own would appear and vanish before it could be read.
    const words = [...speak('Yes.', 0), ...speak('I was there that morning', 0.35)]

    const cues = cuesFromWords(words)

    assert.equal(cues.length, 1)
    assert.match(cues[0].text, /^Yes\./)
  })

  it('never exceeds the character budget', () => {
    const words = speak(
      'the quick brown fox jumps over the lazy dog and then continues running ' +
        'across the field towards the river where it finally stops to drink',
      0,
    )

    for (const cue of cuesFromWords(words)) {
      for (const line of cue.text.split('\n')) {
        assert.ok(
          line.length <= DEFAULT_QC.maxChars,
          `line of ${line.length} chars exceeds ${DEFAULT_QC.maxChars}: ${line}`,
        )
      }
      assert.ok(cue.text.split('\n').length <= DEFAULT_QC.maxLines)
    }
  })

  it('never exceeds the maximum duration', () => {
    // Slow, evenly spaced speech with no pause long enough to break on: the
    // duration ceiling is the only thing that can end a cue here.
    const words: TimedWord[] = Array.from({ length: 40 }, (_, i) => ({
      text: 'word',
      start: i * 0.5,
      end: i * 0.5 + 0.4,
    }))

    for (const cue of cuesFromWords(words)) {
      const length = seconds(cue.end) - seconds(cue.start)
      assert.ok(length <= DEFAULT_QC.maxDur + 0.5, `cue lasts ${length}s`)
    }
  })

  it('moves a cut forced by length back to the end of a clause', () => {
    // Cut where the budget ran out, this read "…of people, who are what" /
    // "matters. …" — and the translation, done cue by cue, inherited the stump.
    const words = speak(
      'We work with rigor, with clarity and without losing sight of people, who are what matters. ' +
        'We would like to meet you and tell your next story together.',
      0,
    )

    const cues = cuesFromWords(words)

    assert.match(cues[0].text, /people,$/)
    assert.match(cues[1].text, /^who are what matters\./)
  })

  it('prefers the end of a sentence to the end of a clause', () => {
    const words = speak('Well, I agree. We should, of course, go there early tomorrow morning', 0)

    const cues = cuesFromWords(words, { ...DEFAULT_QC, maxLines: 1 })

    assert.equal(cues[0].text, 'Well, I agree.')
  })

  it('leaves the cut where it fell rather than strand a scrap', () => {
    // The only comma is two words in: cutting there would put "Look," on
    // screen alone, which is worse than a line that runs on.
    const words = speak(
      'Look, the quick brown fox jumps over the lazy dog and then keeps running across the open field to the river',
      0,
    )

    const cues = cuesFromWords(words)

    assert.match(cues[0].text, /^Look, the quick/)
  })

  it('holds a flash-past cue on screen a little longer', () => {
    const cues = cuesFromWords([{ text: 'Hi', start: 0, end: 0.2 }])

    assert.equal(cues.length, 1)
    assert.ok(seconds(cues[0].end) >= DEFAULT_QC.minDur - 0.05)
  })

  it('will not hold one cue over the start of the next', () => {
    // Overlapping cues get stacked or dropped by players, which is worse than
    // a cue that is only briefly on screen.
    const cues = cuesFromWords([
      { text: 'Hi', start: 0, end: 0.2, speakerId: 'a' },
      { text: 'Bye', start: 0.3, end: 0.5, speakerId: 'b' },
    ])

    assert.equal(cues.length, 2)
    assert.ok(
      seconds(cues[0].end) <= seconds(cues[1].start),
      `${cues[0].end} runs into ${cues[1].start}`,
    )
  })

  it('closes a gap too short to read as a pause, down to the minimum', () => {
    const cues = cuesFromWords([...speak('Hola, ¿qué tal?', 0, 'a'), ...speak('Bien, gracias.', 1.2, 'b')])

    assert.equal(cues.length, 2)
    const gap = seconds(cues[1].start) - seconds(cues[0].end)
    assert.ok(gap >= DEFAULT_QC.minGap - 1e-9 && gap < 0.13, `hueco de ${gap}`)
  })

  it('stays on screen into the silence until it can be read', () => {
    // Forty-odd characters said in 1.2 s, then nothing for three seconds.
    const fast = 'Lo hacemos todo a mano desde siempre aquí.'.split(' ').map((text, i) => ({ text, start: i * 0.15, end: i * 0.15 + 0.15 }))
    const cues = cuesFromWords([...fast, ...speak('Sí.', 4.5)])

    const on = seconds(cues[0].end) - seconds(cues[0].start)
    assert.ok(on >= cues[0].text.length / DEFAULT_QC.cpsWarn - 0.05, `${on} s para ${cues[0].text.length} caracteres`)
    assert.ok(seconds(cues[0].end) <= 4.5 - DEFAULT_QC.minGap)
  })

  it('holds the last cue no longer than its words, which would be billed again', () => {
    const fast = 'Lo hacemos todo a mano desde siempre aquí.'.split(' ').map((text, i) => ({ text, start: i * 0.15, end: i * 0.15 + 0.15 }))
    const cues = cuesFromWords(fast)

    assert.equal(seconds(cues[0].end), 1.2)
  })

  it('does not stop a cut forced by length on "de"', () => {
    // Eighty characters and then "de", with no clause to go back to.
    const words = speak(`${'palabra '.repeat(10).trim()} de la bodega de mi familia`, 0)
    const cues = cuesFromWords(words)

    for (const cue of cues.slice(0, -1)) {
      assert.doesNotMatch(cue.text, /\s(de|la|mi)$/, cue.text)
    }
  })

  it('keeps every line within the limit, not only the total', () => {
    // 80 characters fit a budget of 84, but not as two lines of 42.
    const cues = cuesFromWords(speak('Cuando empecé a trabajar aquí hace veinticuatro años vi una filosofía de trabajo', 0))

    for (const cue of cues) {
      for (const line of cue.text.split('\n')) assert.ok(line.length <= DEFAULT_QC.maxChars, line)
    }
  })

  it('numbers cues from one, in order', () => {
    const words = [...speak('one two', 0), ...speak('three four', 5), ...speak('five six', 10)]

    assert.deepEqual(
      cuesFromWords(words).map(c => c.index),
      [1, 2, 3],
    )
  })

  it('places a word longer than the budget rather than looping on it', () => {
    const monster = 'x'.repeat(DEFAULT_QC.maxChars * 3)
    const cues = cuesFromWords([{ text: monster, start: 0, end: 1 }])

    assert.equal(cues.length, 1)
    assert.equal(cues[0].text, monster)
  })
})

describe('how long the material runs', () => {
  const cue = (start: string, end: string) => ({ index: 1, start, end, text: 'x' })

  it('measures the span, not the speech', () => {
    // A documentary with wordless stretches is not a shorter job than a
    // dialogue-heavy one of the same length. Charging by the sum of the cues
    // would say it was.
    const subs = [cue('00:00:10,000', '00:00:12,000'), cue('00:05:00,000', '00:05:02,500')]

    assert.equal(materialSeconds(subs), 293)
  })

  it('does not assume the cues arrive in order', () => {
    const subs = [cue('00:01:00,000', '00:01:02,000'), cue('00:00:05,000', '00:00:07,000')]

    assert.equal(materialSeconds(subs), 57)
  })

  /**
   * `data` is free-form jsonb and has held every shape this product has ever
   * had. Refusing to translate because the duration could not be computed would
   * turn a billing detail into an outage, so anything unmeasurable is worth
   * zero.
   */
  it('answers zero for anything it cannot measure', () => {
    assert.equal(materialSeconds(undefined), 0)
    assert.equal(materialSeconds([]), 0)
    assert.equal(materialSeconds('nonsense'), 0)
    assert.equal(materialSeconds([{ start: 'later', end: 'sooner' }]), 0)
    assert.equal(materialSeconds([cue('00:00:10,000', '00:00:10,000')]), 0)
  })
})
