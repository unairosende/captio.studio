import Anthropic from '@anthropic-ai/sdk'
import { NextResponse, type NextRequest } from 'next/server'

import { CLAUDE_MODEL } from '@/lib/ai/claude'
import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import {
  TranslationFormatError,
  buildBackTranslationPrompt,
  buildCleanupPrompt,
  buildDistributionPrompt,
  buildProofreadPrompt,
  buildReviewPrompt,
  buildRevisionPrompt,
  buildShortenPrompt,
  buildTranslationPrompt,
  parseDistribution,
  parseReviewResponse,
  parseTranslationResponse,
  type GlossaryEntry,
  type ReviewNote,
  type WordRun,
} from '@/lib/ai/prompt'
import { askInHalves } from '@/lib/ai/halves'
import { billSequence, logUsage } from '@/lib/db/billing'
import { checkAllowance, paywallResponse } from '@/lib/entitlement'
import { costUsd } from '@/lib/pricing'
import { getSequence } from '@/lib/db/sequences'
import { neighbours } from '@/lib/ai/context'
import { cueSeconds, materialSeconds, qcFor, readSettings, reflowText, type Subtitle } from '@/lib/subtitles'
import { readCues, trackIn, type Translations } from '@/lib/subtitles/data'

export const maxDuration = 300

/**
 * Translation runs on Claude, and the customer does not choose.
 *
 * Five providers behind a dropdown was a hobbyist's control panel: a
 * production company wants good subtitles, not a menu containing
 * `qwen-qwq-32b`. Each one was also a row in the subprocessor table, a set of
 * terms to read before anybody could say whether unreleased dialogue trains
 * somebody's model, and a key to rotate — real cost, for a choice nobody
 * wanted.
 *
 * Gemini stays as a fallback that never appears in the interface. One provider
 * would mean one outage takes the product down, and rate limits are routine; a
 * customer who never picked Claude should not have to hear that it is busy.
 *
 * Groq was a second fallback until 2026-12-09. Its free tier refused the second
 * batch in a row, so it rescued little, and it was one more subprocessor.
 */

/**
 * Same budget as Gemini's below, and for the same reason: the fallback has to
 * get its turn inside the function's lifetime.
 */
const CLAUDE_TIMEOUT_MS = 60_000

/**
 * Pinned, and checked against the live API rather than assumed.
 *
 * `gemini-2.5-flash` was here and answers 404 for a key created recently —
 * "no longer available to new users". With a fallback in place that would not
 * have failed loudly: Groq would have quietly served every translation, so the
 * product would have looked fine while running on a provider the subprocessor
 * list does not name as the primary one.
 *
 * `models.list` is not evidence — it still advertises 2.5-flash. Only a real
 * generateContent call tells the truth.
 */
const GEMINI_MODEL = 'gemini-3.5-flash-lite'

/**
 * How long a provider gets before we stop waiting for it.
 *
 * There is a proxy in front of this deployment that gives up at around a
 * hundred seconds and answers with its own HTML error page. Whatever happens
 * after that point cannot reach the caller, so a call left unbounded does not
 * buy patience — it buys a gateway error in place of a JSON one, a client that
 * fails parsing `<!DOCTYPE`, and a fallback that never gets its turn.
 *
 * Sixty seconds because Gemini's latency on a real batch is not a number, it is
 * a range: the same prompt measured 14s, 53s and 87s within one afternoon, with
 * intermittent 503s in between, and the spread is thinking tokens rather than
 * network. Cutting shorter would fail ordinary batches, since nothing comes
 * after Gemini; cutting longer would not fit in the function's lifetime with
 * Claude's minute already spent in front of it.
 */
const GEMINI_TIMEOUT_MS = 60_000

/**
 * Gemini spends output budget on its thinking pass before writing a single
 * character of the answer. At 4096 the reply gets truncated mid-JSON on an
 * ordinary batch, and the failure reads as a malformed response rather than as
 * a budget that was too small.
 */
const MAX_OUTPUT_TOKENS = 16_000

/** How many cues one request may carry. Enough for a batch, far short of a film. */
const MAX_CUES = 60
/** Nobody writes a subtitle this long. A larger value is somebody probing. */
const MAX_CUE_CHARS = 2_000
/**
 * The most of a text one `distribute` request may lay over its batch: several
 * times what thirty subtitles say, so a window that guessed short still has
 * the words, and far short of a book.
 */
const MAX_TEXT_WORDS = 1_500
const MAX_TEXT_CHARS = 20_000

/**
 * How many model calls one request may make, retries and halves included.
 *
 * A batch the model keeps re-segmenting is split in two and each half asked
 * again (see `askInHalves`), and splitting has to stop somewhere or one bad
 * request becomes a bill. Sixteen is what it takes to isolate a single merged
 * pair at the worst position in a batch of thirty — two tries on the whole,
 * then one on each half down to a batch of one — with a little left over. A
 * batch that needs more than that is not unlucky, it is broken, and the caller
 * hears which cue broke it.
 */
const CALL_BUDGET = 16

interface ProviderResult {
  text: string
  tokensIn: number
  tokensOut: number
}

async function callClaude(prompt: string): Promise<ProviderResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('Claude is not configured')

  // No retries: the fallback is the retry, and two Claude attempts would eat Gemini's turn.
  const client = new Anthropic({ apiKey, timeout: CLAUDE_TIMEOUT_MS, maxRetries: 0 })
  const res = await client.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: MAX_OUTPUT_TOKENS,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: prompt }],
  })
  // A refusal is an HTTP 200 with no text in it; thrown, it goes to Gemini like any failure.
  if (res.stop_reason === 'refusal') {
    throw new Error(`Claude declined the batch (${res.stop_details?.category ?? 'no category'})`)
  }
  return {
    text: res.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join(''),
    tokensIn: res.usage.input_tokens,
    // Includes the thinking tokens, which are billed as output.
    tokensOut: res.usage.output_tokens,
  }
}

async function callGemini(prompt: string): Promise<ProviderResult> {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new Error('Gemini is not configured')

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${key}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: MAX_OUTPUT_TOKENS },
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error.message)
  return {
    text: data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '',
    tokensIn: data?.usageMetadata?.promptTokenCount ?? 0,
    tokensOut: data?.usageMetadata?.candidatesTokenCount ?? 0,
  }
}

/**
 * Claude, then Gemini once if Claude would not answer.
 *
 * Bounded to one try each: a prompt Claude rejects will usually be rejected by
 * anything, and a loop of fallbacks turns one bad request into a bill. Without
 * a Claude key, Gemini is the whole chain.
 */
async function translate(prompt: string): Promise<ProviderResult & { model: string }> {
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      return { ...(await callClaude(prompt)), model: CLAUDE_MODEL }
    } catch (err) {
      console.warn('claude failed, falling back to gemini:', err)
    }
  }
  return { ...(await callGemini(prompt)), model: GEMINI_MODEL }
}

/**
 * What the editor asks a model for. Every one of them answers with exactly one
 * string per input cue — that shared contract is what `parseTranslationResponse`
 * enforces, and what stops any of them becoming a way to get arbitrary text
 * back out of a subtitling subscription.
 */
type Task = 'translate' | 'backTranslate' | 'shorten' | 'revise' | 'review' | 'proofread' | 'clean' | 'distribute'

interface Body {
  task?: Task
  cues?: unknown
  /** Original source texts, so `shorten` and `revise` work without inventing. */
  sourceTexts?: string[]
  /**
   * The cues are the original, not a translation: `shorten` and `revise` then
   * work on them with nothing behind them, and `sourceTexts` is ignored.
   */
  original?: boolean
  /** What to change. `revise` only — the reviewer's own words. */
  instructions?: string
  /**
   * The cue numbers behind this batch.
   *
   * Required by every task. `revise` needs them so a correction naming a cue
   * can find it, and `review` so a note can say which cue it is about; the
   * rest need them as the anchor each subtitle travels under, so that a reply
   * short by one can say which one. None of them defaults to positions:
   * numbering a batch by its own positions is right for the first batch and
   * wrong for every one after it, and the damage is silent.
   */
  cueNumbers?: number[]
  targetLang?: string
  sourceLang?: string
  outputMode?: 'horizontal' | 'vertical'
  /** The sequence's settings: lines per subtitle and characters per line. See readSettings. */
  maxLines?: number
  maxChars?: number | null
  glossary?: GlossaryEntry[]
  extraInstructions?: string
  /** Untrusted like the rest: the prompt builder caps and clamps them. */
  corrections?: { source: string; translation: string }[]
  /**
   * Translations the editor already has for the cues just before the batch —
   * the previous batch's, which are not saved yet. Untrusted text, clamped by
   * the prompt builder; only numbers next to the batch are read.
   */
  before?: { n: number; text: string }[]
  /** The saved sequence a translation belongs to; its stored lines are what is translated. */
  sequenceId?: string
  /** `distribute` only: the part of a text in `targetLang` that may say this batch. */
  text?: string
  /** `distribute` only: the text goes on past this batch, into subtitles still to come. */
  more?: boolean
}

/**
 * Translate a batch of cues.
 *
 * The caller sends cues and settings. It does NOT send a prompt: this route
 * composes it. Accepting prose from the client turned a subtitling
 * subscription into an unmetered general-purpose model that anyone with an
 * account could point at anything.
 */
export async function POST(req: NextRequest) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const body = (await req.json()) as Body

  if (!body.targetLang) {
    return NextResponse.json({ error: 'targetLang is required' }, { status: 400 })
  }
  const targetLang = body.targetLang

  if (!Array.isArray(body.cues) || !body.cues.every(c => typeof c === 'string')) {
    return NextResponse.json({ error: 'cues must be an array of strings' }, { status: 400 })
  }
  // Replaced by the stored text for a translation: see WHICH MATERIAL below.
  let cues = body.cues as string[]
  if (!cues.length) return NextResponse.json({ error: 'cues is empty' }, { status: 400 })
  if (cues.length > MAX_CUES) {
    return NextResponse.json({ error: `at most ${MAX_CUES} cues per request` }, { status: 400 })
  }
  if (cues.some(c => c.length > MAX_CUE_CHARS)) {
    return NextResponse.json({ error: 'a cue is implausibly long' }, { status: 400 })
  }

  // Demanded rather than defaulted: see `Body.cueNumbers`.
  if (
    !Array.isArray(body.cueNumbers) ||
    body.cueNumbers.length !== cues.length ||
    !body.cueNumbers.every(n => typeof n === 'number')
  ) {
    return NextResponse.json({ error: 'cueNumbers must be one number per cue' }, { status: 400 })
  }
  const cueNumbers = body.cueNumbers

  // Falls back to the translations themselves when no source is supplied,
  // which is worse but still bounded — never an unbounded free-text field.
  const sourceTexts = Array.isArray(body.sourceTexts) ? body.sourceTexts.slice(0, cues.length) : cues

  // The sequence's own limits, checked rather than trusted, so the length the
  // model is asked for and the breaks put in afterwards are the ones the
  // editor's checks measure against.
  const { maxChars, maxLines, cpsError } = qcFor(readSettings(body))
  const task: Task = body.task ?? 'translate'
  const original = body.original === true
  // Both read the subtitles and answer with notes about them, never with subtitles.
  const notes = task === 'review' || task === 'proofread'

  /**
   * What the model is shown: the whole batch first, and halves of it when the
   * count keeps coming back wrong — so the prompt is a function of the slice,
   * not a string built once.
   */
  interface Slice {
    cues: string[]
    numbers: number[]
    sourceTexts: string[]
  }
  const slice = (from: number, to: number): Slice => ({
    cues: cues.slice(from, to),
    numbers: cueNumbers.slice(from, to),
    sourceTexts: sourceTexts.slice(from, to),
  })

  // A translation's stored track, filled under WHICH MATERIAL below — after
  // the request is validated and before the first prompt is built.
  let stored: Subtitle[] = []
  let storedTranslations: Translations = {}
  const onScreen = new Map<number, number>()
  const earlier = new Map<number, string>()

  let build: (s: Slice) => string
  /** `distribute`: the text's words, which the answer numbers. */
  let words: string[] = []
  if (task === 'backTranslate') {
    build = s =>
      buildBackTranslationPrompt({
        cues: s.cues,
        numbers: s.numbers,
        fromLang: targetLang,
        toLang: body.sourceLang ?? 'Auto-detect',
      })
  } else if (task === 'shorten') {
    build = s =>
      buildShortenPrompt({
        cues: s.cues,
        sourceTexts: original ? undefined : s.sourceTexts,
        numbers: s.numbers,
        lang: targetLang,
        maxChars,
        maxLines,
      })
  } else if (task === 'review') {
    build = s =>
      buildReviewPrompt({
        cues: s.cues,
        sourceTexts: s.sourceTexts,
        numbers: s.numbers,
        lang: targetLang,
        sourceLang: body.sourceLang,
        glossary: body.glossary,
      })
  } else if (task === 'clean') {
    // A transcription just in, corrected and cleaned before anybody reads it.
    // `targetLang` is the language the text is in: there is no other here.
    build = s =>
      buildCleanupPrompt({
        cues: s.cues,
        numbers: s.numbers,
        lang: targetLang,
        glossary: body.glossary,
      })
  } else if (task === 'distribute') {
    // A text somebody already has, in another language than the speech,
    // cut over the subtitles transcribed from it. See buildDistributionPrompt.
    const text = typeof body.text === 'string' ? body.text : ''
    words = text.split(/\s+/).filter(Boolean)
    if (!words.length) return NextResponse.json({ error: 'text is required to distribute' }, { status: 400 })
    if (words.length > MAX_TEXT_WORDS || text.length > MAX_TEXT_CHARS) {
      return NextResponse.json({ error: `at most ${MAX_TEXT_WORDS} words of text per request` }, { status: 400 })
    }
    build = s =>
      buildDistributionPrompt({
        cues: s.cues,
        numbers: s.numbers,
        words,
        lang: targetLang,
        sourceLang: body.sourceLang,
        more: body.more === true,
      })
  } else if (task === 'proofread') {
    build = s =>
      buildProofreadPrompt({
        cues: s.cues,
        numbers: s.numbers,
        lang: body.sourceLang,
        glossary: body.glossary,
      })
  } else if (task === 'revise') {
    if (typeof body.instructions !== 'string' || !body.instructions.trim()) {
      return NextResponse.json(
        { error: 'instructions are required to revise a translation' },
        { status: 400 },
      )
    }
    const instructions = body.instructions
    build = s =>
      buildRevisionPrompt({
        cues: s.cues,
        sourceTexts: original ? undefined : s.sourceTexts,
        numbers: s.numbers,
        lang: targetLang,
        maxChars,
        maxLines,
        instructions,
        glossary: body.glossary,
      })
  } else if (task === 'translate') {
    build = s =>
      buildTranslationPrompt({
        cues: s.cues,
        numbers: s.numbers,
        targetLang,
        sourceLang: body.sourceLang,
        maxChars,
        maxLines,
        glossary: body.glossary,
        extraInstructions: body.extraInstructions,
        corrections: body.corrections,
        // From the stored track, read below before any call is made.
        seconds: s.numbers.map(n => onScreen.get(n) ?? 0),
        cps: cpsError,
        context: neighbours(stored, s.numbers, n => earlier.get(n) ?? trackIn(storedTranslations, targetLang)?.find(c => c.index === n)?.text),
      })
  } else {
    return NextResponse.json({ error: 'unknown task' }, { status: 400 })
  }

  // Last thing before spending money, and after every validation: a malformed
  // request should hear why it is malformed, not that the trial is over.
  const allowance = await checkAllowance(ctx.orgId, 'translate')
  if (!allowance.allowed) return paywallResponse(allowance)

  // WHICH MATERIAL THIS BELONGS TO.
  //
  // The plans are sold in minutes of material, so a translation has to name the
  // saved sequence it is part of, and it translates that sequence's own words:
  // the cue numbers in the request pick lines of the stored track, and the text
  // that goes to the model is the stored text. Taking the request's text, any
  // billed upload or tiny saved sequence could carry a whole feature's worth of
  // lines through for free. The charge is the stored span's growth beyond what
  // is already paid for (billSequence), so a transcribed job costs nothing more
  // and an import is charged once, as it grows.
  //
  // An unsaved sequence, or lines added since the last save, are refused rather
  // than waved through; the fix is a save, which the editor makes every couple
  // of seconds.
  //
  // Only a translation. Everything else here reads or reworks text that is
  // already present — it cannot bring new material in, and the minutes were
  // charged when the material arrived. Demanding an identifier from those would
  // have broken the overlength auto-fix, the QA pass, the correction pass and
  // the review for nothing.
  if (task === 'translate') {
    const sequenceId = typeof body.sequenceId === 'string' ? body.sequenceId : ''
    const sequence = sequenceId ? await getSequence(ctx.orgId, sequenceId) : null
    if (sequenceId && !sequence) return NextResponse.json({ error: 'Unknown sequence' }, { status: 404 })

    const cues0 = sequence ? readCues(sequence.data) : null
    stored = cues0?.subtitles ?? []
    storedTranslations = cues0?.translations ?? {}
    for (const c of stored) onScreen.set(c.index, cueSeconds(c))
    for (const b of Array.isArray(body.before) ? body.before : []) {
      if (Number.isInteger(b?.n) && typeof b?.text === 'string') earlier.set(b.n, b.text)
    }
    const byNumber = new Map(stored.map(c => [c.index, c.text]))
    const saved = cueNumbers.map(n => byNumber.get(n))
    if (!sequence || saved.some(t => t === undefined)) {
      return NextResponse.json(
        {
          error:
            'Guarda la secuencia antes de traducirla: el plan se cuenta en minutos de ' +
            'material, y lo que no está guardado todavía no se puede medir.',
        },
        { status: 400 },
      )
    }
    cues = saved as string[]

    // Computed from what is stored, never from the request. A duration the
    // browser supplies is a duration the browser can set to one second.
    await billSequence(ctx.orgId, sequenceId, materialSeconds(stored))
  }

  try {
    /** One model call, metered whether or not the reply turns out usable. */
    const ask = async (s: Slice): Promise<string> => {
      const { text, tokensIn, tokensOut, model } = await translate(build(s))

      // Metered before parsing, and on every attempt: the tokens were spent
      // whether or not the reply was usable, and a bill that only counts
      // successes under-reports cost.
      await logUsage({
        orgId: ctx.orgId,
        userId: ctx.userId,
        sequenceId: body.sequenceId ?? null,
        kind: 'translate',
        model,
        unitsIn: tokensIn,
        unitsOut: tokensOut,
        // Priced against whichever model actually answered, which is not always
        // the primary one: a batch served by a fallback is not priced as Claude.
        costUsd: costUsd(model, { unitsIn: tokensIn, unitsOut: tokensOut }),
        // What the trial is denominated in. Counted here rather than from the
        // reply, so a batch that came back unusable still spends its allowance —
        // the provider charged for it either way.
        cues: s.cues.length,
      })
      return text
    }

    // One batch, one text: halving would hand each half the whole text and
    // let both claim the same words. Two tries, then the refusal is the answer.
    if (task === 'distribute') {
      const s = slice(0, cues.length)
      let runs: (WordRun | null)[] | null = null
      let refusal: TranslationFormatError | null = null
      for (let attempt = 0; attempt < 2 && !runs; attempt++) {
        try {
          runs = parseDistribution(await ask(s), s.numbers, s.cues, words.length)
        } catch (err) {
          if (!(err instanceof TranslationFormatError)) throw err
          refusal = err
        }
      }
      if (!runs) throw refusal ?? new TranslationFormatError('El modelo no respondió a este lote.')
      // How far into the text this batch reached, and how much of that nobody says.
      const used = runs.reduce((end, r) => Math.max(end, r?.to ?? 0), 0)
      const placed = runs.reduce((sum, r) => sum + (r ? r.to - r.from + 1 : 0), 0)
      return NextResponse.json({
        translations: runs.map(r => (r ? reflowText(words.slice(r.from - 1, r.to).join(' '), maxChars, maxLines) : '')),
        used,
        skipped: used - placed,
      })
    }

    const parse = (text: string, s: Slice): (string | ReviewNote)[] =>
      notes
        ? parseReviewResponse(text, s.numbers, s.cues)
        : parseTranslationResponse(text, s.numbers, s.cues)

    const answer = await askInHalves(
      cues.length,
      async (from, to) => {
        const s = slice(from, to)
        // A slice with nothing in it is answered here. Blank cues are never
        // shown to the model, and a prompt with no subtitles in it invites an
        // answer with none — which is the one reply that would be refused.
        if (!notes && !s.cues.some(c => c.trim())) return s.cues.map(() => '')
        return parse(await ask(s), s)
      },
      CALL_BUDGET,
    )

    // A review answers with notes about the subtitles rather than with
    // subtitles, so nothing here is laid out and nothing is a cue. It leaves by
    // its own door: a caller reading `translations` must never find prose in it.
    if (notes) return NextResponse.json({ notes: answer as ReviewNote[] })

    const translations = answer as string[]

    // Layout happens here, not in the prompt. The model returns one line per
    // cue and this puts the breaks in — the same rules the quality check
    // measures against, so the two can never disagree.
    //
    // Not applied to a back-translation: that text exists to be diffed against
    // the source, and a line break inserted for a reader it never has would
    // show up as a difference nobody wrote.
    const laidOut =
      task === 'backTranslate' ? translations : translations.map(t => reflowText(t, maxChars, maxLines))

    return NextResponse.json({ translations: laidOut })
  } catch (err) {
    if (err instanceof TranslationFormatError) {
      // The caller can retry this one; it is the model misbehaving, not the request.
      return NextResponse.json({ error: `${err.message} Vuelve a intentarlo.` }, { status: 502 })
    }
    // A provider that would not answer, or our own failure. Its words went
    // straight to the editor before — in English, naming the fallback the
    // interface never shows and its account id — so they stay in the log.
    console.error('translate failed:', err)
    return NextResponse.json(
      { error: 'El servicio de traducción no responde ahora mismo. Espera un minuto y vuelve a intentarlo.' },
      { status: 503 },
    )
  }
}
