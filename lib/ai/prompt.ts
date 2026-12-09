import type { Neighbour } from './context.ts'

export interface GlossaryEntry {
  term: string
  /** Empty means "leave this term exactly as written". */
  translation?: string
  /**
   * How the transcription gets the term wrong — "Capccio" for "Captio".
   * Respelled to the term after transcribing; never shown to a model.
   */
  variants?: string[]
  /**
   * Learned from the team's corrections rather than typed (lib/subtitles/learned.ts).
   * Asked for less firmly, and below everything typed: an inference, not a decision.
   */
  learned?: boolean
}

export interface TranslationRequest {
  /** Cue texts, in order. */
  cues: string[]
  /** The numbers these cues carry on screen, in the same order. */
  numbers: number[]
  targetLang: string
  /** Omitted or 'Auto-detect' lets the model work it out. */
  sourceLang?: string
  maxChars: number
  /** Lines a subtitle may take: 1 or 2. Two when omitted. */
  maxLines?: number
  glossary?: GlossaryEntry[]
  extraInstructions?: string
  /** Lines like these, as the team corrected their translation before. See `correctionsLike`. */
  corrections?: { source: string; translation: string }[]
  /** Seconds each subtitle is on screen, in the same order as `cues`. Read with `cps`: see `readableChars`. */
  seconds?: number[]
  /** The reading speed the quality check calls an error (QcConfig.cpsError). */
  cps?: number
  /** The subtitles either side of the batch. See `neighbours`. */
  context?: { before: Neighbour[]; after: Neighbour[] }
}

/**
 * The rule that cost the most to find.
 *
 * Models left to their own devices re-segment: they merge two short cues or
 * split a long one, and the batch comes back with a different number of entries
 * than it went in with. Every translation after that point is attached to the
 * wrong timecode, which looks like a translation quality problem and is not.
 *
 * The count is restated as a hard constraint here, and verified in
 * `parseTranslationResponse` — asking is not enough on its own.
 *
 * Asking was not enough with a bare array either. Thirty strings went in and
 * twenty-nine came back, twice in a row, and nothing in either reply said
 * which two had been merged. So every subtitle now travels as an object
 * carrying its number, and comes back the same way: the number is the anchor
 * the model completes one by one, and it is what lets the parser say "47 is
 * missing" rather than "the count is off".
 */
const FIXED_COUNT_RULES = [
  'CRITICAL — THE SUBTITLE COUNT IS FIXED: return exactly one entry per input subtitle, carrying the same "n", in the same order.',
  '• NEVER split one subtitle into two entries, and NEVER merge two subtitles into one — every "n" in the input appears exactly once in the output.',
  // The merge that happens most: a sentence split across two cues by the
  // transcription, which a translator "helpfully" reunites.
  '• A subtitle that stops mid-sentence is translated as the fragment it is — the sentence continues in the next subtitle. Do NOT move words between subtitles.',
  // Where a line breaks is lib/subtitles/layout.ts's job, and asking for it here
  // is what made the count unreliable: told to break long text, a model that
  // cannot write \n often opens a second array entry instead — thirty cues came
  // back as thirty-two, and the batch was refused.
  '• NEVER insert line breaks. Return each subtitle as one single line of text.',
  '',
]

/** A cue with nothing in it. */
const isBlank = (text: string | undefined) => !text?.trim()

/**
 * One object per subtitle, numbered, in place of a bare array.
 *
 * Blank cues are left out. There is nothing to translate in one, and an empty
 * string is the entry models handle worst: one answers it with `,,` and the
 * JSON will not parse, another skips it and the batch is short by one. The
 * parser knows which cues were blank and answers for them itself.
 */
function subtitleObjects(numbers: number[], cues: string[], sourceTexts?: string[]) {
  return numbers.flatMap((n, i) =>
    isBlank(cues[i])
      ? []
      : [{ n, ...(sourceTexts ? { source: sourceTexts[i] ?? '' } : {}), text: cues[i] }],
  )
}

/** The output instruction every string-per-cue task ends with. */
const returnLine = (count: number, what: string) =>
  `Return ONLY a JSON array of exactly ${count} objects, one per input subtitle, each {"n": <the subtitle's n>, "text": "<${what}>"}, in the same order. No markdown, no commentary.`

/**
 * What a glossary may be, so that it cannot become something else.
 *
 * It is the one part of this prompt written freely by the caller, and the
 * prompt is composed on the server precisely so that a subtitling subscription
 * cannot be spent as a general-purpose model. A few dozen short terms is what
 * the feature is; past these limits somebody is using a terminology table as a
 * text box.
 */
// A project's 200 and its client's 200 (MAX_GLOSSARY in app/api/projects/route.ts).
const MAX_GLOSSARY_ENTRIES = 400
const MAX_GLOSSARY_CHARS = 200

/**
 * How much prose a caller may put in front of the model in one request.
 *
 * The same reasoning as the glossary limits above, applied to the field that
 * is actually prose. A reviewer's corrections are a handful of lines — "the
 * 18th repeats the end of the 17th, trim it" — and past this somebody is using
 * a subtitle editor as a text box.
 *
 * The cap is the second line of defence, not the first. The output contract is
 * the first: every task here must answer with exactly one entry per input cue
 * or `parseTranslationResponse` refuses the batch, so even an instruction that
 * talked the model into writing something else would produce nothing the
 * caller could read back.
 */
const MAX_INSTRUCTION_CHARS = 2_000

/** How long one review note may be. A sentence, not a paragraph. */
const MAX_NOTE_CHARS = 240

/**
 * The language review notes are written in: the interface's, whatever the
 * subtitles are in. Left unsaid, the model picked one — Catalan notes for a
 * Catalan track, English ones for a Spanish original — so the same panel
 * spoke a different language from one review to the next.
 *
 * A rule among the others was not enough: the cues pulled harder, and Catalan
 * tracks kept getting Catalan notes. What held, measured against Gemini, was
 * all three of: the role says it, the note's shape is given in Spanish, and
 * the order is repeated after the cues, the last thing read before replying.
 * A finished example sentence held too, but was copied into every note.
 */
const NOTE_LANG = 'Spanish'
const NOTE_SHAPE = '<una frase en español, del tipo: «…» está mal porque …; debería ser «…»>'

/** A prose section, clamped, or nothing at all when there is no prose. */
function instructionBlock(heading: string, text?: string): string[] {
  const trimmed = (text ?? '').trim().slice(0, MAX_INSTRUCTION_CHARS)
  return trimmed ? [heading, trimmed, ''] : []
}

const clean = (v: unknown): string =>
  typeof v === 'string' ? v.trim().slice(0, MAX_GLOSSARY_CHARS) : ''

/** The client picks these, so they are bounded like everything else it sends: a dozen, each clamped like a term. */
const MAX_CORRECTIONS = 12

function correctionExamples(pairs: TranslationRequest['corrections']): string[] {
  const used = (Array.isArray(pairs) ? pairs : [])
    .slice(0, MAX_CORRECTIONS)
    .map(p => ({ source: clean(p?.source), translation: clean(p?.translation) }))
    .filter(p => p.source && p.translation)
  if (!used.length) return []
  return [
    "TEAM CORRECTIONS (similar lines from this client's earlier work, with the translation the team corrected them to — where the same words or phrasing appear, translate them the same way; never copy a correction onto a subtitle it does not translate):",
    ...used.map(p => `• ${JSON.stringify(p.source)} → ${JSON.stringify(p.translation)}`),
    '',
  ]
}

function glossaryRules(entries: GlossaryEntry[] = []): string[] {
  const used = entries
    .slice(0, MAX_GLOSSARY_ENTRIES)
    .map(g => ({ term: clean(g?.term), translation: clean(g?.translation), learned: g?.learned === true }))
    .filter(g => g.term)
  const typed = used.filter(g => !g.learned)
  // Only a learned rendering means anything: one with no translation would say "keep it" on a guess.
  const learned = used.filter(g => g.learned && g.translation)

  return [
    ...(typed.length
      ? [
          'GLOSSARY (overrides every rule above — apply exactly):',
          ...typed.map(g =>
            g.translation
              ? `• "${g.term}" must be translated as "${g.translation}"`
              : `• "${g.term}" must be kept unchanged, exactly as written`,
          ),
          '',
        ]
      : []),
    ...(learned.length
      ? [
          "HOW THIS PROJECT'S TRANSLATORS RENDER THESE TERMS (learned from their corrections — use them unless the line clearly means something else):",
          ...learned.map(g => `• "${g.term}" → "${g.translation}"`),
          '',
        ]
      : []),
  ]
}

/**
 * The glossary for text in the original language: how each term is written,
 * not what it becomes in another language.
 */
function glossarySpelling(entries: GlossaryEntry[] = []): string[] {
  const terms = entries.slice(0, MAX_GLOSSARY_ENTRIES).map(g => clean(g?.term)).filter(Boolean)
  if (!terms.length) return []
  return ['GLOSSARY (how these terms are written — apply exactly):', ...terms.map(t => `• "${t}"`), '']
}

/**
 * How many characters each subtitle can hold at the speed a viewer reads, for
 * the subtitles where that is fewer than the line budget allows.
 *
 * The line budget alone let a translation fill two full lines on a cue that is
 * on screen for a second, which the quality check then flagged as unreadable
 * after the fact. Never below one second's worth, so a cue the transcription
 * left very short is not squeezed to a word.
 */
function readableChars(req: TranslationRequest): Map<number, number> {
  const fit = new Map<number, number>()
  const cps = req.cps ?? 0
  if (!Array.isArray(req.seconds) || !(cps > 0)) return fit
  const budget = req.maxChars * (req.maxLines ?? 2)
  req.numbers.forEach((n, i) => {
    const s = req.seconds![i]
    if (!Number.isFinite(s) || s <= 0) return
    const chars = Math.max(Math.round(cps), Math.floor(s * cps))
    if (chars < budget) fit.set(n, chars)
  })
  return fit
}

/** Neighbours shown per side, whatever the caller sends. */
const MAX_NEIGHBOURS = 3

/**
 * The subtitles either side of the batch, to read and not to answer.
 *
 * Clamped like the corrections: the translations in it may come from the
 * browser, which makes them text the caller writes.
 */
function contextBlock(context: TranslationRequest['context']): string[] {
  const pick = (list: unknown) =>
    (Array.isArray(list) ? (list as Neighbour[]) : [])
      .filter(c => Number.isInteger(c?.n) && clean(c?.source))
      .map(c => ({ n: c.n, source: clean(c.source), ...(clean(c.translation) ? { translation: clean(c.translation) } : {}) }))
  const before = pick(context?.before).slice(-MAX_NEIGHBOURS)
  const after = pick(context?.after).slice(0, MAX_NEIGHBOURS)
  if (!before.length && !after.length) return []
  return [
    'CONTEXT (the subtitles just before and after this batch, with their translation where there is one — read them so the batch continues what came before and leads into what follows; do NOT translate them and do NOT include them in your answer):',
    ...(before.length ? [`Before: ${JSON.stringify(before)}`] : []),
    ...(after.length ? [`After: ${JSON.stringify(after)}`] : []),
    '',
  ]
}

/**
 * Compose the translation prompt.
 *
 * This lives on the server, and the client sends cues rather than prose. When
 * the client supplied the prompt, any paying subscriber could send arbitrary
 * text and use our AI credit as a general-purpose model — the subscription
 * bought a subtitle translator, not an LLM to resell.
 */
export function buildTranslationPrompt(req: TranslationRequest): string {
  const from = req.sourceLang && req.sourceLang !== 'Auto-detect' ? ` from ${req.sourceLang}` : ''
  const target = req.targetLang
  const fit = readableChars(req)
  const items = subtitleObjects(req.numbers, req.cues).map(o =>
    fit.has(o.n) ? { n: o.n, max: fit.get(o.n), text: o.text } : o,
  )

  return [
    `You are a professional subtitler. Translate the following subtitles${from} into ${target}. A viewer reads each one once, while it is on screen, and cannot go back.`,
    '',
    // A budget, not a layout instruction. The model decides how much text to
    // write, which is a translation decision; reflowText decides where it
    // breaks, which is typography and is already solved, tested and free.
    //
    // Asking for both cost 15,000 thinking tokens and seventy seconds a batch,
    // and one run answered with the deliberation itself — «"test confirmador"
    // (16) vs "prueba confirmatoria" (20)» — where the JSON was supposed to be.
    'LENGTH BUDGET:',
    `• Keep each subtitle under ${req.maxChars * (req.maxLines ?? 2)} characters — prefer shorter wording, never drop meaning`,
    ...(fit.size
      ? [
          // A target, not a wall: a subtitle that loses a fact to fit is worse
          // than one the quality check flags as fast.
          '• A subtitle carrying "max" is on screen too briefly for that: "max" is how many characters a viewer can read in the time it shows. Aim for it by condensing the way a subtitler does — drop repetitions, false starts, filler and words the picture makes obvious — but keep every name, number, negation and fact. If the meaning cannot fit, keep the meaning and go over',
        ]
      : []),
    '',
    ...FIXED_COUNT_RULES,
    // Literal until 2026-12-09, inherited from sub-translate: "word for word",
    // "preserve the word order". It read as a calque, and it is not how
    // subtitles are translated — faithful to what is meant, natural to read,
    // condensed only where the viewer cannot keep up. Unai's call.
    'TRANSLATION RULES:',
    `• Translate what is meant, in the tone and register it is said, as a native ${target} subtitler would write it — natural ${target}, not a word-for-word rendering`,
    '• Never add anything the source does not say, and never leave out anything that matters to what it says',
    '• Keep each speaker\'s register: formal stays formal, colloquial stays colloquial, and a person addressed one way (tú or usted, du or Sie) is addressed that way throughout',
    '• A subtitle that continues a sentence must read as the continuation of the one before it. Keep each part of the meaning in the subtitle where it is said; reorder only inside a subtitle',
    '• Keep proper names and brand names as written in the source. Translate everything else, technical words included, unless the glossary says otherwise',
    `• Use ${target}'s own punctuation, quotation marks and number format${target === 'Spanish' ? ' (opening ¿ and ¡)' : ''}`,
    '• Keep what is in [brackets] or (parentheses) as a sound description or a speaker label, translated, and keep a leading dash that marks a change of speaker',
    '• Translate the same term the same way every time',
    '',
    // Before the glossary, which overrides every rule above it — a correction included.
    ...correctionExamples(req.corrections),
    ...glossaryRules(req.glossary),
    ...instructionBlock(
      'ADDITIONAL INSTRUCTIONS (apply to every subtitle):',
      req.extraInstructions,
    ),
    ...contextBlock(req.context),
    returnLine(items.length, 'translation'),
    '',
    'SOURCE:',
    JSON.stringify(items),
  ].join('\n')
}

/**
 * Translate back to the source language, to see what the translation lost.
 *
 * Literal on purpose: this is a diagnostic, not a deliverable. A fluent
 * back-translation would paper over exactly the drift it exists to reveal.
 */
export function buildBackTranslationPrompt(req: {
  cues: string[]
  numbers: number[]
  fromLang: string
  toLang: string
}): string {
  const to = req.toLang === 'Auto-detect' ? 'the original language' : req.toLang
  const items = subtitleObjects(req.numbers, req.cues)
  return [
    `You are a professional subtitle translator. Translate each subtitle from ${req.fromLang} back to ${to}.`,
    '',
    'RULES:',
    '• Translate literally and accurately — this is for quality checking, not for delivery',
    '• Keep line breaks using \\n if the source has them',
    '',
    ...FIXED_COUNT_RULES,
    returnLine(items.length, 'back-translation'),
    '',
    'SOURCE:',
    JSON.stringify(items),
  ].join('\n')
}

/**
 * Rewrite over-long cues to fit.
 *
 * The original source text goes in alongside the translation: without it the
 * model shortens by guessing what matters, and what gets dropped is whatever
 * the translator chose to keep.
 */
export function buildShortenPrompt(req: {
  cues: string[]
  /** Omitted when the subtitles being shortened are the original themselves. */
  sourceTexts?: string[]
  numbers: number[]
  lang: string
  maxChars: number
  /** Lines a subtitle may take: 1 or 2. Two when omitted. */
  maxLines?: number
}): string {
  const items = subtitleObjects(req.numbers, req.cues, req.sourceTexts)
  return [
    `You are a professional subtitle editor. Each subtitle in ${req.lang} is too long.`,
    '',
    'LENGTH BUDGET:',
    `• Keep each subtitle under ${req.maxChars * (req.maxLines ?? 2)} characters in total`,
    '',
    'RULES:',
    '• Rephrase only as much as needed to fit — keep the exact same meaning',
    '• Do NOT drop information; compress wording instead',
    '',
    ...FIXED_COUNT_RULES,
    returnLine(items.length, 'shortened text'),
    '',
    req.sourceTexts
      ? 'SUBTITLES ("source" is the original, for meaning; "text" is the translation that is too long — rewrite it):'
      : 'SUBTITLES ("text" is the original subtitle that is too long — rewrite it in the same language):',
    JSON.stringify(items),
  ].join('\n')
}

/**
 * Clean up a transcription, and put right what the recogniser misheard.
 *
 * Applied by itself after every transcription (Unai's call, 2026-12-09), with
 * what was heard kept beside each line so the change shows and can be undone.
 * The model hears nothing: it corrects only what the words around a mistake
 * give away, and leaves a doubt as it found it. Subtitles, not a verbatim
 * record: fillers and stumbles go, everything the speaker said stays.
 */
export function buildCleanupPrompt(req: {
  cues: string[]
  numbers: number[]
  /** The language spoken, when known. */
  lang?: string
  glossary?: GlossaryEntry[]
}): string {
  const spoken = req.lang && req.lang !== 'Auto-detect' ? ` in ${req.lang}` : ''
  const items = subtitleObjects(req.numbers, req.cues)
  return [
    `You are a professional subtitle editor. These subtitles were transcribed automatically from speech${spoken}: a speech recogniser wrote them and nobody has read them yet. Return each one corrected and cleaned, in the same language.`,
    '',
    'CORRECT:',
    "• A word the recogniser almost certainly misheard: it makes no sense where it stands, and a word that sounds like it would. Decide from the words around it. You cannot hear the audio, so if you are not sure, leave it as it is",
    '• Spelling, punctuation and capitalisation',
    '• Names and terms: as the glossary writes them, and the same way in every subtitle',
    '',
    'CLEAN — these are subtitles, not a verbatim record:',
    '• Remove hesitations and fillers (eh, em, mm, and words like "o sea", "pues", "I mean", "you know" where they carry no meaning), false starts, and words repeated because the speaker stumbled',
    '• Words repeated at the end of one subtitle and the start of the next: keep them once, in the first',
    '• A subtitle that is nothing but filler: return it unchanged',
    '',
    'KEEP:',
    "• Everything the speaker actually says, in their words: never summarise, shorten, reword or improve it, and never add what was not said",
    '• Their grammar: do not add, drop or reorder a word to make a sentence correct. Only fillers and stumbles go',
    '• Their register, dialect and swearing',
    '• Speaker labels and sound tags in parentheses or brackets, and dialogue dashes, exactly as they are',
    '',
    ...FIXED_COUNT_RULES,
    ...glossarySpelling(req.glossary),
    returnLine(items.length, 'corrected text'),
    '',
    'SUBTITLES:',
    JSON.stringify(items),
  ].join('\n')
}

/**
 * Correct a translation that already exists, without redoing it.
 *
 * The pass a reviewer actually asks for. Retranslating from scratch throws
 * away every fix already made by hand and rolls the dice again on the rest;
 * what somebody wants after reading a draft is these five lines changed and
 * the other ninety-nine left exactly as they are.
 *
 * The source texts go in beside the translations for the same reason they do
 * in `buildShortenPrompt`: without them a correction is applied to wording the
 * model can no longer check against what was said.
 */
export interface RevisionRequest {
  /** The current translations — the text being corrected. */
  cues: string[]
  /**
   * The original cues, in the same order, so a correction cannot drift.
   * Omitted when what is being corrected is the original: a transcription
   * has nothing behind it, and a misheard word is exactly the content a
   * correction there is meant to change.
   */
  sourceTexts?: string[]
  /**
   * The cue numbers these translations carry on screen, in the same order.
   *
   * A reviewer writes "subtitle 18 repeats the end of 17", and a request only
   * ever carries a batch — cue 18 is somewhere in the middle of one batch and
   * absent from every other. Without the numbers the model has nothing to
   * match that instruction against, and the batch that does contain cue 18
   * would count it as its own eighteenth line.
   */
  numbers: number[]
  lang: string
  maxChars: number
  /** Lines a subtitle may take: 1 or 2. Two when omitted. */
  maxLines?: number
  /** What to change. The reviewer's own words. */
  instructions: string
  glossary?: GlossaryEntry[]
}

export function buildRevisionPrompt(req: RevisionRequest): string {
  const items = subtitleObjects(req.numbers, req.cues, req.sourceTexts)
  return [
    `You are a professional subtitle editor. Revise these subtitles in ${req.lang} by applying the corrections below.`,
    '',
    'LENGTH BUDGET:',
    `• Keep each subtitle under ${req.maxChars * (req.maxLines ?? 2)} characters — prefer shorter wording, never drop meaning`,
    '',
    ...FIXED_COUNT_RULES,
    'REVISION RULES:',
    // The instruction the whole feature rests on. A model handed a list of
    // corrections and a batch of subtitles will happily improve the ones
    // nobody complained about, and the reviewer's earlier hand edits go with
    // them — so the batch comes back changed in places they had already
    // settled, and there is no way to tell which changes were asked for.
    '• Return every subtitle. Change ONLY the ones the corrections name or describe',
    '• Reproduce every other subtitle EXACTLY as given, character for character',
    '• A correction naming a subtitle number applies to that number and no other',
    '• If a correction names a number that is not in this batch, ignore it',
    ...(req.sourceTexts ? ['• Keep the meaning of the original source text — corrections adjust wording, not content'] : []),
    '• Maintain consistent terminology throughout',
    '',
    ...(req.sourceTexts ? glossaryRules(req.glossary) : glossarySpelling(req.glossary)),
    ...instructionBlock('CORRECTIONS TO APPLY:', req.instructions),
    returnLine(items.length, 'revised text'),
    '',
    // One object per subtitle rather than three arrays to be read in step —
    // the same lesson buildReviewPrompt learned: parallel arrays made the
    // model count, and it counted wrong.
    req.sourceTexts
      ? 'SUBTITLES ("n" is the number a correction may name; "source" is the original, for meaning; "text" is the current translation — revise it):'
      : 'SUBTITLES ("n" is the number a correction may name; "text" is the original subtitle, as transcribed — revise it in the same language):',
    JSON.stringify(items),
  ].join('\n')
}

/**
 * Read the translation and say what is wrong with it.
 *
 * The pass that finds what the quality check cannot measure: a line whose
 * meaning drifted, a term spelled two ways, text duplicated across a split.
 * Its output is notes, not subtitles — so it runs on its own and never shares
 * a reply with a translation. Asking for both in one answer is what taught the
 * model to re-segment in the first place, and every rule in FIXED_COUNT_RULES
 * is a scar from it.
 *
 * Takes no prose from the caller, deliberately. `revise` is where a reviewer's
 * own words belong; a task that accepted free text *and* answered with free
 * text would be a general-purpose model wearing a subtitle editor's clothes.
 */
export function buildReviewPrompt(req: {
  /** The translations to read. */
  cues: string[]
  /** The originals they came from, which is what makes drift visible. */
  sourceTexts: string[]
  /** The numbers these cues carry on screen — every note cites one. */
  numbers: number[]
  lang: string
  sourceLang?: string
  glossary?: GlossaryEntry[]
}): string {
  const from = req.sourceLang && req.sourceLang !== 'Auto-detect' ? ` from ${req.sourceLang}` : ''

  return [
    `You are a senior subtitle reviewer who writes every report in ${NOTE_LANG}. Read these subtitles translated${from} into ${req.lang} against their source and report only what is wrong.`,
    '',
    'WHAT TO REPORT:',
    '• Text duplicated across two subtitles — the end of one repeated at the start of the next',
    '• Meaning that changed: a negation lost, a tense flipped, a number or name altered',
    '• A term translated one way here and another way elsewhere in the batch',
    '• Capitalisation of a proper name that disagrees with the rest of the batch',
    '• Wording no native speaker would use',
    '',
    'WHAT NOT TO REPORT:',
    // Left to itself a model writes one note per subtitle, because it was asked
    // for notes and an empty answer feels like a failure. A hundred notes that
    // each say "this is fine, though you could consider…" is not a review; it is
    // a wall nobody reads twice, and it buries the four that mattered.
    '• Anything you would describe as "fine", "good", "acceptable" or "could be slightly better"',
    '• Style preferences, alternative phrasings, or praise',
    '• Line length, reading speed and timing — those are measured elsewhere, not by you',
    '',
    'RULES:',
    '• Report NOTHING unless it is a real mistake a professional would correct',
    '• An empty array is the correct answer for a batch with no mistakes — return it',
    '• At most one note per subtitle',
    // The anchor that keeps a review honest. A model asked for problems will
    // produce problems, and the invented ones read exactly like the real ones
    // — until it has to quote the words, at which point there is nothing to
    // quote. It also fixes the number: the quote and the "n" come off the same
    // object, so there is no arithmetic left to get wrong.
    '• Every note must quote the exact words it is about, copied character for character from that subtitle\'s "translation"',
    '• "cue" is the "n" of the subtitle you quoted. Do not report a note against any other number',
    `• Each note is one sentence in ${NOTE_LANG}, under ${MAX_NOTE_CHARS} characters, naming what is wrong and what it should be`,
    '• "level" is "error" when the meaning is wrong, "warn" when it reads badly but says the right thing',
    // What lets the panel apply a note with one click. Only the quoted span
    // changes, so a fix can never rewrite the rest of the line by accident.
    '• "quote" is those exact words; "fix" is what they should read instead, in the subtitle\'s language — an empty string when they should simply go',
    '',
    ...glossaryRules(req.glossary),
    `Return ONLY a JSON array of objects, each {"cue": <n>, "level": "error"|"warn", "note": "${NOTE_SHAPE}", "quote": "<the exact words>", "fix": "<what they should be>"}. No markdown, no commentary.`,
    '',
    // One object per subtitle rather than three arrays to be read in step.
    // Parallel arrays made the model count, and it counted wrong: a fault in
    // the sixth subtitle came back filed against the fifth, which is worse
    // than no review at all — it sends somebody to correct a line that is
    // already right.
    'SUBTITLES:',
    JSON.stringify(
      req.numbers.map((n, i) => ({
        n,
        source: req.sourceTexts[i] ?? '',
        translation: req.cues[i] ?? '',
      })),
    ),
    '',
    // Last, after the cues: see NOTE_LANG.
    `Write every "note" in ${NOTE_LANG}, whatever language the subtitles are in.`,
  ].join('\n')
}

/**
 * Read the original and say what is wrong with it.
 *
 * The review's twin for the track that has no source behind it: what the
 * transcription misheard, misspelt or wrote two ways. Same contract as the
 * review — notes that quote their words, nothing when there is nothing, at
 * most one per subtitle — because the panel that shows them is the same.
 */
export function buildProofreadPrompt(req: {
  cues: string[]
  numbers: number[]
  /** The language spoken, when known. */
  lang?: string
  glossary?: GlossaryEntry[]
}): string {
  const spoken = req.lang && req.lang !== 'Auto-detect' ? ` in ${req.lang}` : ''

  return [
    `You are a senior subtitle proofreader who writes every report in ${NOTE_LANG}. These subtitles were transcribed from speech${spoken}. Read them and report only what is wrong.`,
    '',
    'WHAT TO REPORT:',
    '• A word that was almost certainly misheard — it makes no sense where it stands, and a word that sounds like it would',
    '• Spelling and grammar mistakes, and punctuation that changes how a line reads',
    '• Text duplicated across two subtitles — the end of one repeated at the start of the next',
    '• A name or term written one way here and another way elsewhere in the batch, or not as the glossary writes it',
    '• Capitalisation of a proper name that disagrees with the rest of the batch',
    '',
    'WHAT NOT TO REPORT:',
    '• How the speaker chose to say something — a transcription records speech, it does not improve it',
    '• Anything you would describe as "fine", "good", "acceptable" or "could be slightly better"',
    '• Style preferences, alternative phrasings, or praise',
    '• Line length, reading speed and timing — those are measured elsewhere, not by you',
    '',
    'RULES:',
    '• Report NOTHING unless it is a real mistake a professional would correct',
    '• An empty array is the correct answer for a batch with no mistakes — return it',
    '• At most one note per subtitle',
    '• Every note must quote the exact words it is about, copied character for character from that subtitle\'s "text"',
    '• "cue" is the "n" of the subtitle you quoted. Do not report a note against any other number',
    `• Each note is one sentence in ${NOTE_LANG}, under ${MAX_NOTE_CHARS} characters, naming what is wrong and what it should be`,
    '• "level" is "error" when a word is wrong — misheard, misspelt, a name altered — and "warn" when it only reads badly',
    '• "quote" is those exact words; "fix" is what they should read instead, in the subtitle\'s language — an empty string when they should simply go',
    '',
    ...glossarySpelling(req.glossary),
    `Return ONLY a JSON array of objects, each {"cue": <n>, "level": "error"|"warn", "note": "${NOTE_SHAPE}", "quote": "<the exact words>", "fix": "<what they should be>"}. No markdown, no commentary.`,
    '',
    'SUBTITLES:',
    JSON.stringify(req.numbers.map((n, i) => ({ n, text: req.cues[i] ?? '' }))),
    '',
    `Write every "note" in ${NOTE_LANG}, whatever language the subtitles are in.`,
  ].join('\n')
}

/**
 * Lay a text somebody already has over subtitles cut from the speech, when
 * the two are in different languages.
 *
 * Words cannot be matched across languages, so the model decides by meaning
 * which words of the text say what each subtitle says. It answers with word
 * numbers, never with words: what reaches the screen is the text, cut where
 * the model said, and not a word of it rewritten — which is also what keeps
 * this task from being a way to get any other text out of the model.
 *
 * Asked a batch at a time, with the part of the text that may belong to it;
 * `more` says whether the text after these subtitles is for the next batch or
 * is simply not said in the video.
 */
export function buildDistributionPrompt(req: {
  cues: string[]
  numbers: number[]
  /** The text's words, in order. */
  words: string[]
  /** The language of the text. */
  lang: string
  /** The language spoken, when known. */
  sourceLang?: string
  more: boolean
}): string {
  const spoken = req.sourceLang && req.sourceLang !== 'Auto-detect' ? ` in ${req.sourceLang}` : ''
  const items = subtitleObjects(req.numbers, req.cues)
  return [
    `You are lining up a text with subtitles. The SUBTITLES were transcribed from speech${spoken}. The TEXT says the same in ${req.lang}: a translation or a transcript of that speech, written by somebody else. Every word of the TEXT has a number.`,
    '',
    'For each subtitle, give the run of TEXT words that says what the subtitle says: the number of its first word and of its last word.',
    '• Runs follow the TEXT in order and never overlap: each one starts after the one before it ends.',
    '• Leave no holes: a run starts right after the previous one ends, unless the words in between are said in none of these subtitles.',
    '• Cut where the meaning breaks — after punctuation, between clauses — never inside a phrase such as "of the".',
    '• A subtitle that nothing in the TEXT says: {"n": <its n>, "from": 0, "to": 0}.',
    req.more
      ? '• The TEXT runs on past these subtitles: what comes after them belongs to subtitles that follow, so stop where these stop.'
      : '• These are the last subtitles: TEXT left after them is not said in the video and belongs to none of them.',
    '',
    `Return ONLY a JSON array of exactly ${items.length} objects, one per subtitle, each {"n": <the subtitle's n>, "from": <first word number>, "to": <last word number>}, in the same order. No markdown, no commentary.`,
    '',
    'SUBTITLES:',
    JSON.stringify(items),
    '',
    'TEXT:',
    req.words.map((w, i) => `${i + 1}:${w}`).join(' '),
  ].join('\n')
}

/** Words `from` to `to` of a text, counted from 1, both included. */
export interface WordRun {
  from: number
  to: number
}

/**
 * Read the runs, or refuse them: every subtitle once, each run inside the
 * text, in order and none overlapping. Null for a subtitle the text does not
 * say, and for a blank one, which the model was never shown.
 */
export function parseDistribution(raw: string, numbers: number[], cues: string[], words: number): (WordRun | null)[] {
  const runs = new Map<number, WordRun | null>()
  for (const entry of jsonArray(raw)) {
    const { n, from, to } = (entry ?? {}) as Record<string, unknown>
    if (typeof n !== 'number' || typeof from !== 'number' || typeof to !== 'number' || !Number.isInteger(from) || !Number.isInteger(to)) {
      throw new TranslationFormatError('El modelo devolvió un tramo sin número de cue o sin palabras.')
    }
    if (!numbers.includes(n)) throw new TranslationFormatError(`El modelo devolvió el cue ${n}, que no está en este lote.`)
    if (runs.has(n)) throw new TranslationFormatError(`El modelo devolvió el cue ${n} dos veces.`)
    if (from === 0 && to === 0) { runs.set(n, null); continue }
    if (from < 1 || to < from || to > words) {
      throw new TranslationFormatError(`El modelo dio al cue ${n} las palabras ${from}–${to}, que no están en el texto.`)
    }
    runs.set(n, { from, to })
  }

  const missing = numbers.filter((n, i) => !isBlank(cues[i]) && !runs.has(n))
  if (missing.length) throw new TranslationFormatError(`El modelo no devolvió el cue ${missing.join(', ')}.`)

  let last = 0
  return numbers.map((n, i) => {
    const run = isBlank(cues[i]) ? null : runs.get(n) ?? null
    if (run) {
      if (run.from <= last) throw new TranslationFormatError(`El modelo dio al cue ${n} palabras que ya eran de otro.`)
      last = run.to
    }
    return run
  })
}

export class TranslationFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TranslationFormatError'
  }
}

/** The JSON array in a reply, or a refusal. */
function jsonArray(raw: string): unknown[] {
  const cleaned = raw.replace(/```json\n?|```\n?/g, '').trim()

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw new TranslationFormatError(`El modelo devolvió un JSON mal formado: «${cleaned.slice(0, 120)}».`)
  }

  if (!Array.isArray(parsed)) {
    throw new TranslationFormatError('El modelo devolvió algo que no es una lista de cues.')
  }
  return parsed
}

/**
 * Read the model's reply, or refuse it.
 *
 * Matched by number, not by position. A reply short by one used to be refused
 * as a whole with nothing to say about which cue had gone; now the missing
 * number is named, and the caller can retry a smaller batch around it. The
 * re-segmentation guard is still absolute — a merge or a split means every
 * cue from that point on would land on the wrong timecode — it is just no
 * longer blind.
 *
 * Blank cues were never sent (see `subtitleObjects`) and are answered here
 * with a blank, whatever the model did or did not say about them.
 *
 * Never falls back to the source text. A cue that silently stays untranslated
 * looks like a finished job and ships that way; a visible error does not.
 */
export function parseTranslationResponse(raw: string, numbers: number[], cues: string[]): string[] {
  const inBatch = new Set(numbers)
  const byNumber = new Map<number, string>()

  for (const entry of jsonArray(raw)) {
    const { n, text } = (entry ?? {}) as Record<string, unknown>
    if (typeof n !== 'number' || typeof text !== 'string') {
      throw new TranslationFormatError('El modelo devolvió una entrada sin número de cue o sin texto.')
    }
    if (!inBatch.has(n)) {
      throw new TranslationFormatError(`El modelo devolvió el cue ${n}, que no está en este lote: partió uno.`)
    }
    if (byNumber.has(n)) {
      throw new TranslationFormatError(`El modelo devolvió el cue ${n} dos veces: lo partió.`)
    }
    byNumber.set(n, text)
  }

  // A cue that came back empty is a merge in disguise: its words are in a
  // neighbour, and an entry was written so the count would look right.
  const missing = numbers.filter((n, i) => !isBlank(cues[i]) && isBlank(byNumber.get(n)))
  if (missing.length) {
    throw new TranslationFormatError(
      `El modelo no devolvió nada para el cue ${missing.join(', ')}: lo juntó con uno vecino.`,
    )
  }

  return numbers.map((n, i) => (isBlank(cues[i]) ? '' : byNumber.get(n) ?? ''))
}

/** One thing a reviewer would fix, tied to the cue it is about. */
export interface ReviewNote {
  /** The cue number on screen, not a position in any batch. */
  cue: number
  level: 'warn' | 'error'
  note: string
  /** The words the note is about, present in the cue as it was reviewed. */
  quote?: string
  /** What `quote` should read instead; empty when the words should go. */
  fix?: string
}

/**
 * Read the review, and bound it.
 *
 * Every other task here answers with exactly one entry per input cue, and
 * that shared shape is what stops any of them being used to get arbitrary text
 * out of a subtitling subscription. A review cannot keep it — notes are prose,
 * and there are fewer of them than there are cues.
 *
 * So it is bounded deliberately rather than by luck: at most one note per cue
 * in the batch, each clamped to a sentence, and every note naming a cue this
 * batch does not contain is dropped. What comes back is still shaped by the
 * subtitles that went in. Together with the prompt taking no prose from the
 * caller, there is no request whose reply is larger or freer than the material
 * it was asked about.
 *
 * Malformed replies are dropped entry by entry rather than refused wholesale.
 * A miscounted translation has to be refused because every later cue would
 * land on the wrong timecode; a review that came back with one unusable note
 * still has the other nine, and losing them would be the more expensive
 * mistake.
 */
export function parseReviewResponse(raw: string, cueNumbers: number[], cues: string[]): ReviewNote[] {
  const inBatch = new Set(cueNumbers)
  const seen = new Set<number>()
  const notes: ReviewNote[] = []

  for (const entry of jsonArray(raw)) {
    if (!entry || typeof entry !== 'object') continue
    const { cue, level, note, quote, fix } = entry as Record<string, unknown>

    // A note about a cue that is not here cannot be shown next to anything.
    if (typeof cue !== 'number' || !inBatch.has(cue) || seen.has(cue)) continue

    const text = typeof note === 'string' ? note.trim().slice(0, MAX_NOTE_CHARS) : ''
    if (!text) continue

    seen.add(cue)
    const n: ReviewNote = { cue, level: level === 'error' ? 'error' : 'warn', note: text }
    // A fix is offered only for words that are really there. A quote the cue
    // does not contain was invented, and its fix would have nothing to replace.
    const said = cues[cueNumbers.indexOf(cue)] ?? ''
    if (typeof quote === 'string' && quote && said.includes(quote) && typeof fix === 'string' && fix !== quote) {
      n.quote = quote
      n.fix = fix.slice(0, MAX_NOTE_CHARS)
    }
    notes.push(n)
  }

  return notes
}
