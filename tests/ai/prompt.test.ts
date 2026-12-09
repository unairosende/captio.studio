import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  TranslationFormatError,
  buildCleanupPrompt,
  buildDistributionPrompt,
  buildProofreadPrompt,
  buildReviewPrompt,
  buildRevisionPrompt,
  buildTranslationPrompt,
  parseDistribution,
  parseReviewResponse,
  parseTranslationResponse,
} from '../../lib/ai/prompt.ts'

const base = { cues: ['Hola', 'Adiós'], numbers: [1, 2], targetLang: 'English', maxChars: 42 }

describe('buildTranslationPrompt', () => {
  it('states the exact cue count, twice', () => {
    // Once as a rule and once in the output instruction: models drop a single
    // mention far more often than a repeated one.
    const p = buildTranslationPrompt(base)
    assert.match(p, /THE SUBTITLE COUNT IS FIXED/)
    assert.match(p, /exactly 2 objects/)
  })

  /**
   * The budget is two lines' worth, because two lines is the ceiling a cue is
   * laid out to. What the model is told is how much text to write; where it
   * breaks is reflowText's decision, made after the reply arrives.
   */
  it('carries the character limit through as a total budget', () => {
    assert.match(buildTranslationPrompt(base), /under 84 characters/)
    assert.match(buildTranslationPrompt({ ...base, maxChars: 32 }), /under 64 characters/)
  })

  /**
   * The rule that keeps the count honest. Asked to break long text, a model
   * that will not write \n opens a second array entry instead, and a batch of
   * thirty comes back as thirty-two — which parseTranslationResponse refuses,
   * losing the whole batch rather than one cue.
   */
  it('forbids line breaks, so a break cannot become an extra entry', () => {
    assert.match(buildTranslationPrompt(base), /NEVER insert line breaks/)
    assert.doesNotMatch(buildTranslationPrompt(base), /characters per line/)
  })

  it('names the source language only when it is known', () => {
    assert.match(buildTranslationPrompt({ ...base, sourceLang: 'Spanish' }), /from Spanish into/)
    assert.doesNotMatch(buildTranslationPrompt({ ...base, sourceLang: 'Auto-detect' }), / from /)
    assert.doesNotMatch(buildTranslationPrompt(base), / from /)
  })

  it('numbers every cue, so the model completes a list rather than counting', () => {
    // A bare array of strings came back one short, twice, and nothing in the
    // reply said which two cues had been merged. With the number on each
    // entry the parser can name the one that is missing.
    assert.match(buildTranslationPrompt(base), /\[\{"n":1,"text":"Hola"\},\{"n":2,"text":"Adiós"\}\]/)
  })

  it('leaves blank cues out, and counts only what was sent', () => {
    // An empty string is the entry models handle worst: one answers `,,` and
    // the JSON will not parse, another skips it and the batch is one short.
    const p = buildTranslationPrompt({ ...base, cues: ['Hola', '  ', 'Adiós'], numbers: [7, 8, 9] })
    assert.match(p, /exactly 2 objects/)
    assert.match(p, /\[\{"n":7,"text":"Hola"\},\{"n":9,"text":"Adiós"\}\]/)
  })

  it('renders glossary entries, including terms to leave alone', () => {
    const p = buildTranslationPrompt({
      ...base,
      glossary: [
        { term: 'Hacienda', translation: 'Tax Office' },
        { term: 'Movistar' },
        { term: '   ' },
      ],
    })
    assert.match(p, /"Hacienda" must be translated as "Tax Office"/)
    assert.match(p, /"Movistar" must be kept unchanged/)
    // A blank row in the glossary table is not an instruction.
    assert.doesNotMatch(p, /"" must be/)
  })

  it('asks for learned terms less firmly than typed ones, and never to keep a term on a guess', () => {
    const p = buildTranslationPrompt({
      ...base,
      glossary: [
        { term: 'Hacienda', translation: 'Tax Office' },
        { term: 'finca', translation: 'estate', learned: true },
        { term: 'Viña Real', learned: true },
      ],
    })
    assert.match(p, /"Hacienda" must be translated as "Tax Office"/)
    assert.match(p, /learned from their corrections[^\n]*\n• "finca" → "estate"/)
    assert.doesNotMatch(p, /"finca" must be/)
    assert.doesNotMatch(p, /Viña Real/)
  })

  it('bounds the glossary, which is the one field the caller writes freely', () => {
    const p = buildTranslationPrompt({
      ...base,
      glossary: [
        { term: 'x'.repeat(500), translation: 'y'.repeat(500) },
        // Not a row anybody typed: the shape is whatever arrived over HTTP.
        { term: 42 as unknown as string },
        ...Array.from({ length: 1000 }, (_, i) => ({ term: `term${i}` })),
      ],
    })

    const rules = p.split('\n').filter(l => l.startsWith('• "'))
    // A project's glossary and its client's, and no more.
    assert.ok(rules.length <= 400, `the glossary should be capped, got ${rules.length} rules`)
    assert.ok(!rules.some(l => l.length > 500), 'no single rule should carry an essay')
    assert.doesNotMatch(p, /"42"/)
  })

  it('omits optional sections entirely when unused', () => {
    const p = buildTranslationPrompt(base)
    assert.doesNotMatch(p, /GLOSSARY/)
    assert.doesNotMatch(p, /ADDITIONAL INSTRUCTIONS/)
    assert.doesNotMatch(p, /TEAM CORRECTIONS/)
  })

  it('passes through extra instructions and the team\'s corrections', () => {
    const p = buildTranslationPrompt({
      ...base,
      extraInstructions: 'Tutea al espectador',
      corrections: [{ source: 'el hielo se rompe antes de que amanezca', translation: 'The ice cracks before dawn.' }],
      glossary: [{ term: 'Nuka', translation: '' }],
    })
    assert.match(p, /Tutea al espectador/)
    assert.match(p, /"el hielo se rompe antes de que amanezca" → "The ice cracks before dawn\."/)
    // Before the glossary, which overrides every rule above it.
    assert.ok(p.indexOf('TEAM CORRECTIONS') < p.indexOf('GLOSSARY'))
  })

  it('bounds the corrections the caller sends, as it bounds the glossary', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ source: `line ${i} ${'x'.repeat(900)}`, translation: 'y'.repeat(900) }))
    const p = buildTranslationPrompt({ ...base, corrections: [...many, { source: 'no translation' } as never] })
    const lines = p.split('\n').filter(l => l.startsWith('• "line '))
    assert.equal(lines.length, 12)
    assert.ok(!lines.some(l => l.length > 500), 'no correction should carry an essay')
  })

  it('bounds the prose the caller writes, as it bounds the glossary', () => {
    const p = buildTranslationPrompt({ ...base, extraInstructions: 'x'.repeat(9_000) })
    const line = p.split('\n').find(l => l.startsWith('xxx'))!
    assert.ok(line.length <= 2_000, `instructions should be clamped, got ${line.length}`)
  })

  it('asks for a natural translation, not a word-for-word one', () => {
    const p = buildTranslationPrompt(base)
    assert.doesNotMatch(p, /LITERALLY|word for word as much/)
    assert.match(p, /not a word-for-word rendering/)
  })

  it('gives a reading-speed budget only to the cues too short for the line budget', () => {
    // 1.5 s at 21 cps is 31 characters; 9 s would allow more than the 84 of two lines.
    const p = buildTranslationPrompt({ ...base, seconds: [1.5, 9], cps: 21 })
    assert.match(p, /\{"n":1,"max":31,"text":"Hola"\}/)
    assert.match(p, /\{"n":2,"text":"Adiós"\}/)
    assert.match(p, /"max" is how many characters a viewer can read/)
  })

  it('never squeezes a cue below one second of reading, nor trusts a duration that is not one', () => {
    const p = buildTranslationPrompt({ ...base, seconds: [0.2, Number.NaN], cps: 21 })
    assert.match(p, /\{"n":1,"max":21,/)
    assert.match(p, /\{"n":2,"text":"Adiós"\}/)
    assert.doesNotMatch(buildTranslationPrompt(base), /"max"/)
  })

  it('shows the neighbouring subtitles as context, clamped, and asks for them not to be answered', () => {
    const p = buildTranslationPrompt({
      ...base,
      context: {
        before: [1, 2, 3, 4].map(n => ({ n: n + 10, source: `antes ${n}`, translation: n === 4 ? 'z'.repeat(900) : undefined })),
        after: [{ n: 40, source: 'después' }],
      },
    })
    assert.match(p, /do NOT include them in your answer/)
    // The three closest before the batch, not the first three.
    assert.doesNotMatch(p, /antes 1/)
    assert.match(p, /"n":14,"source":"antes 4","translation":"z{200}"\}/)
    assert.match(p, /After: \[\{"n":40,"source":"después"\}\]/)
    // The count the model owes is still the batch's own.
    assert.match(p, /exactly 2 objects/)
  })
})

describe('the length budget', () => {
  it('follows the lines a subtitle may take', () => {
    assert.match(buildTranslationPrompt(base), /under 84 characters/)
    assert.match(buildTranslationPrompt({ ...base, maxLines: 1 }), /under 42 characters/)
  })
})

describe('buildRevisionPrompt', () => {
  const revision = {
    cues: ['A nivel varietal, a nivel de producciones', 'Lo embotellamos'],
    sourceTexts: ['At varietal level, at production level', 'We bottle it'],
    numbers: [18, 19],
    lang: 'Spanish',
    maxChars: 42,
    instructions: 'Subtítulo 18: recorta la repetición del anterior.',
  }

  it('keeps the fixed-count contract every other task keeps', () => {
    const p = buildRevisionPrompt(revision)
    assert.match(p, /THE SUBTITLE COUNT IS FIXED/)
    assert.match(p, /exactly 2 objects/)
  })

  it('pairs each translation with its number and its source in one object', () => {
    // Without the number, cue 18 is the eighteenth line of some batch and the
    // eighteenth line of a batch is not cue 18. Without the source beside it,
    // a correction is applied to wording the model can no longer check.
    const p = buildRevisionPrompt(revision)
    assert.match(p, /\{"n":18,"source":"At varietal level, at production level","text":"A nivel varietal, a nivel de producciones"\}/)
    assert.match(p, /"n":19/)
    assert.match(p, /recorta la repetición del anterior/)
  })

  it('orders every untouched subtitle returned exactly as it came', () => {
    // The whole point of revising rather than retranslating: a model left to
    // improve what nobody complained about undoes the hand edits already made,
    // and nothing in the reply says which changes were asked for.
    const p = buildRevisionPrompt(revision)
    assert.match(p, /Change ONLY the ones the corrections name/)
    assert.match(p, /EXACTLY as given, character for character/)
  })

  it('bounds the corrections, which are prose the caller writes freely', () => {
    const p = buildRevisionPrompt({ ...revision, instructions: 'y'.repeat(9_000) })
    const line = p.split('\n').find(l => l.startsWith('yyy'))!
    assert.ok(line.length <= 2_000, `corrections should be clamped, got ${line.length}`)
  })

  it('applies the glossary, which a correction pass still has to respect', () => {
    const p = buildRevisionPrompt({ ...revision, glossary: [{ term: 'Terroir' }] })
    assert.match(p, /"Terroir" must be kept unchanged/)
  })
})

describe('parseTranslationResponse', () => {
  const numbers = [17, 18]
  const cues = ['uno', 'dos']

  it('reads the entries back in the order of the batch, whatever order they came in', () => {
    const reply = '[{"n":18,"text":"two"},{"n":17,"text":"one"}]'
    assert.deepEqual(parseTranslationResponse(reply, numbers, cues), ['one', 'two'])
  })

  it('tolerates markdown fences', () => {
    const reply = '```json\n[{"n":17,"text":"one"},{"n":18,"text":"two"}]\n```'
    assert.deepEqual(parseTranslationResponse(reply, numbers, cues), ['one', 'two'])
  })

  it('names the cue a merged batch is missing', () => {
    // The bug this exists for: thirty cues answered with twenty-nine. A count
    // could only say the batch was short; the number says which one, so the
    // caller can ask again about a smaller batch around it.
    assert.throws(
      () => parseTranslationResponse('[{"n":17,"text":"one two"}]', numbers, cues),
      (e: Error) => e instanceof TranslationFormatError && /cue 18/.test(e.message),
    )
  })

  it('treats an empty translation of a non-empty cue as the same merge', () => {
    // An entry was written so the count would look right, and the words are
    // in the neighbour.
    assert.throws(
      () => parseTranslationResponse('[{"n":17,"text":"one two"},{"n":18,"text":""}]', numbers, cues),
      (e: Error) => e instanceof TranslationFormatError && /cue 18/.test(e.message),
    )
  })

  it('rejects a split, whether it repeats a number or invents one', () => {
    assert.throws(
      () => parseTranslationResponse('[{"n":17,"text":"o"},{"n":17,"text":"ne"},{"n":18,"text":"two"}]', numbers, cues),
      (e: Error) => e instanceof TranslationFormatError && /cue 17 dos veces/.test(e.message),
    )
    assert.throws(
      () => parseTranslationResponse('[{"n":17,"text":"one"},{"n":18,"text":"two"},{"n":19,"text":"three"}]', numbers, cues),
      (e: Error) => e instanceof TranslationFormatError && /cue 19/.test(e.message),
    )
  })

  it('answers for a blank cue itself, whether or not the model mentioned it', () => {
    // It was never sent (see buildTranslationPrompt), so nothing is owed for it.
    const blank = ['uno', '', 'dos']
    const nums = [1, 2, 3]
    const reply = '[{"n":1,"text":"one"},{"n":3,"text":"two"}]'
    assert.deepEqual(parseTranslationResponse(reply, nums, blank), ['one', '', 'two'])
    const mentioned = '[{"n":1,"text":"one"},{"n":2,"text":""},{"n":3,"text":"two"}]'
    assert.deepEqual(parseTranslationResponse(mentioned, nums, blank), ['one', '', 'two'])
  })

  it('rejects malformed or wrongly shaped replies', () => {
    assert.throws(() => parseTranslationResponse('not json at all', [1], ['x']), TranslationFormatError)
    assert.throws(() => parseTranslationResponse('{"a":1}', [1], ['x']), TranslationFormatError)
    assert.throws(() => parseTranslationResponse('["one","two"]', numbers, cues), TranslationFormatError)
    assert.throws(() => parseTranslationResponse('[{"n":"17","text":"one"}]', [17], ['x']), TranslationFormatError)
    assert.throws(() => parseTranslationResponse('[{"n":17,"text":1}]', [17], ['x']), TranslationFormatError)
  })

  it('never substitutes the source text on failure', () => {
    // Silently returning the original would look like a finished translation
    // and ship that way.
    let threw = false
    try {
      parseTranslationResponse('garbage', numbers, cues)
    } catch {
      threw = true
    }
    assert.equal(threw, true)
  })
})

describe('buildReviewPrompt', () => {
  const review = {
    cues: ['Lo intentamos mejorar. No había mucha más información,', 'sobre el suelo.'],
    sourceTexts: ['We tried to improve it. There is far more information now,', 'about the soil.'],
    numbers: [17, 18],
    lang: 'Spanish',
    sourceLang: 'English',
  }

  it('pairs each subtitle with its number in one object', () => {
    // Three arrays to be read in step made the model count, and it counted
    // wrong: a fault in the sixth subtitle came back filed against the fifth.
    const p = buildReviewPrompt(review)
    assert.match(p, /"n":17/)
    assert.match(p, /"source":"We tried to improve it/)
    assert.match(p, /"translation":"Lo intentamos mejorar/)
  })

  it('makes the model quote what it is complaining about', () => {
    // The anchor that keeps a review honest: asked for problems, a model
    // produces problems, and the invented ones read exactly like the real ones
    // until it has to quote words that are not there.
    assert.match(buildReviewPrompt(review), /quote the exact words/)
  })

  it('says that finding nothing is an answer', () => {
    assert.match(buildReviewPrompt(review), /empty array is the correct answer/)
  })

  it('leaves length and timing to the checks that measure them', () => {
    assert.match(buildReviewPrompt(review), /those are measured elsewhere/)
  })
})

describe('buildProofreadPrompt', () => {
  const proof = {
    cues: ['Lo embotellamos en la vodega', 'con la Reserva de la familia.'],
    numbers: [41, 42],
    lang: 'Spanish',
    glossary: [{ term: 'Reserva de la Familia', translation: 'Family Reserve' }],
  }

  it('reads the original on its own, numbered, with nothing behind it', () => {
    const p = buildProofreadPrompt(proof)
    assert.match(p, /\{"n":41,"text":"Lo embotellamos en la vodega"\}/)
    assert.doesNotMatch(p, /"source"/)
    assert.match(p, /transcribed from speech in Spanish/)
  })

  it('keeps the review\'s contract: quote the words, nothing when there is nothing', () => {
    const p = buildProofreadPrompt(proof)
    assert.match(p, /quote the exact words/)
    assert.match(p, /empty array is the correct answer/)
  })

  it('gives the glossary as spelling, not as a translation the original never needs', () => {
    const p = buildProofreadPrompt(proof)
    assert.match(p, /• "Reserva de la Familia"/)
    assert.doesNotMatch(p, /Family Reserve/)
  })
})

describe('buildCleanupPrompt', () => {
  const clean = {
    cues: ['Eh, lo embotellamos en la vodega', '', 'con Viña Rial.'],
    numbers: [7, 8, 9],
    lang: 'Spanish',
    glossary: [{ term: 'Viña Real', translation: 'Viña Real Estate' }],
  }

  it('sends the transcription numbered, without its blank lines or anything behind it', () => {
    const p = buildCleanupPrompt(clean)
    assert.match(p, /\{"n":7,"text":"Eh, lo embotellamos en la vodega"\}/)
    assert.doesNotMatch(p, /"n":8/)
    assert.doesNotMatch(p, /"source"/)
    assert.match(p, /transcribed automatically from speech in Spanish/)
    assert.match(p, /exactly 2 objects/)
  })

  it('holds the count, and corrects only what the words around a mistake give away', () => {
    const p = buildCleanupPrompt(clean)
    assert.match(p, /THE SUBTITLE COUNT IS FIXED/)
    assert.match(p, /if you are not sure, leave it as it is/)
    assert.match(p, /do not add, drop or reorder a word/)
  })

  it('gives the glossary as spelling', () => {
    const p = buildCleanupPrompt(clean)
    assert.match(p, /• "Viña Real"/)
    assert.doesNotMatch(p, /Viña Real Estate/)
  })
})

describe('buildRevisionPrompt on the original', () => {
  it('corrects the words themselves, without a source to keep the meaning of', () => {
    // A misheard word is the content a correction to a transcription changes;
    // the rule that guards a translation's meaning would forbid exactly that.
    const p = buildRevisionPrompt({
      cues: ['Lo embotellamos en la vodega'],
      numbers: [41],
      lang: 'Spanish',
      maxChars: 42,
      instructions: '41: bodega, con b.',
    })
    assert.match(p, /\{"n":41,"text":"Lo embotellamos en la vodega"\}/)
    assert.doesNotMatch(p, /Keep the meaning of the original source text/)
    assert.match(p, /original subtitle, as transcribed/)
  })
})

describe('parseReviewResponse', () => {
  const batch = [17, 18, 19]
  const texts = ['No ho va fer', 'quatrecentes persones', 'transcorre el temps']

  it('reads notes and keeps the cue numbers they name', () => {
    const notes = parseReviewResponse(
      '[{"cue":17,"level":"error","note":"The meaning is inverted."}]',
      batch,
      texts,
    )
    assert.deepEqual(notes, [{ cue: 17, level: 'error', note: 'The meaning is inverted.' }])
  })

  it('accepts an empty review', () => {
    assert.deepEqual(parseReviewResponse('[]', batch, texts), [])
  })

  it('drops a note about a cue this batch does not contain', () => {
    // It would otherwise be shown beside whatever cue 84 happens to be, and
    // send somebody to correct a line that is already right.
    assert.deepEqual(parseReviewResponse('[{"cue":84,"level":"error","note":"x"}]', batch, texts), [])
  })

  it('keeps one note per cue', () => {
    const notes = parseReviewResponse(
      '[{"cue":17,"level":"warn","note":"first"},{"cue":17,"level":"error","note":"second"}]',
      batch,
      texts,
    )
    assert.equal(notes.length, 1)
    assert.equal(notes[0].note, 'first')
  })

  it('clamps a note to a sentence and an unknown level to a warning', () => {
    const notes = parseReviewResponse(
      JSON.stringify([{ cue: 18, level: 'catastrophic', note: 'z'.repeat(9_000), quote: 'quatrecentes', fix: 'z'.repeat(9_000) }]),
      batch,
      texts,
    )
    assert.equal(notes[0].level, 'warn')
    assert.ok(notes[0].note.length <= 240, `got ${notes[0].note.length}`)
    assert.ok(notes[0].fix!.length <= 240, `got ${notes[0].fix!.length}`)
  })

  it('drops the unusable entries and keeps the rest', () => {
    // Unlike a miscounted translation, which has to be refused: there every
    // later cue would land on the wrong timecode, and here nine good notes
    // would be thrown away over one bad one.
    const notes = parseReviewResponse(
      '[null,{"cue":"17","note":"not a number"},{"cue":19,"note":"   "},{"cue":18,"level":"error","note":"real"}]',
      batch,
      texts,
    )
    assert.deepEqual(notes, [{ cue: 18, level: 'error', note: 'real' }])
  })

  it('keeps a fix only for words the cue really contains', () => {
    const notes = parseReviewResponse(
      JSON.stringify([
        { cue: 18, level: 'error', note: 'Calc.', quote: 'quatrecentes', fix: 'quatre-centes' },
        { cue: 19, level: 'warn', note: 'Invented.', quote: 'transcórrer', fix: 'x' },
        { cue: 17, level: 'warn', note: 'No-op.', quote: 'fer', fix: 'fer' },
      ]),
      batch,
      texts,
    )
    assert.deepEqual(notes, [
      { cue: 18, level: 'error', note: 'Calc.', quote: 'quatrecentes', fix: 'quatre-centes' },
      { cue: 19, level: 'warn', note: 'Invented.' },
      { cue: 17, level: 'warn', note: 'No-op.' },
    ])
  })

  it('writes notes in the interface\'s language, whatever the subtitles are in', () => {
    for (const p of [
      buildReviewPrompt({ cues: ['a'], sourceTexts: ['b'], numbers: [1], lang: 'Catalan' }),
      buildProofreadPrompt({ cues: ['a'], numbers: [1], lang: 'English' }),
    ]) {
      // In the role and in the reply's shape: a rule among the others lost to the cues' language.
      assert.match(p, /who writes every report in Spanish/)
      assert.match(p, /"note": "<una frase en español/)
      assert.match(p, /Write every "note" in Spanish, whatever language the subtitles are in\.$/)
    }
  })

  it('asks for the words and their fix', () => {
    assert.match(buildReviewPrompt({ cues: ['a'], sourceTexts: ['b'], numbers: [1], lang: 'Catalan' }), /"quote": "<the exact words>", "fix"/)
  })

  it('refuses a reply that is not an array at all', () => {
    assert.throws(() => parseReviewResponse('nonsense', batch, texts), TranslationFormatError)
    assert.throws(() => parseReviewResponse('{"cue":17}', batch, texts), TranslationFormatError)
  })
})

describe('laying a text in another language over the subtitles', () => {
  const cues = ['Buenos días a todos.', '', 'Gracias por venir.']
  const numbers = [4, 5, 6]

  it('numbers the words and shows only the subtitles with something in them', () => {
    const p = buildDistributionPrompt({ cues, numbers, words: ['Good', 'morning,', 'everyone.'], lang: 'English', more: true })
    assert.match(p, /1:Good 2:morning, 3:everyone\./)
    assert.match(p, /exactly 2 objects/)
    assert.match(p, /belongs to subtitles that follow/)
  })

  it('reads the runs, with nothing for a blank subtitle or one the text does not say', () => {
    const raw = '[{"n":4,"from":1,"to":3},{"n":6,"from":0,"to":0}]'
    assert.deepEqual(parseDistribution(raw, numbers, cues, 5), [{ from: 1, to: 3 }, null, null])
  })

  it('refuses runs that overlap, leave the text or miss a subtitle', () => {
    const refuse = (raw: string) => assert.throws(() => parseDistribution(raw, numbers, cues, 5), TranslationFormatError)
    refuse('[{"n":4,"from":1,"to":3},{"n":6,"from":3,"to":5}]')
    refuse('[{"n":4,"from":1,"to":3},{"n":6,"from":4,"to":9}]')
    refuse('[{"n":4,"from":1,"to":3}]')
    refuse('[{"n":4,"from":1,"to":3},{"n":6,"from":4,"to":5},{"n":7,"from":0,"to":0}]')
  })
})
