import { reflowText } from './layout.ts'
import { looksLikeTimecode, secToSrt, tcToMs } from './timecode.ts'
import { DEFAULT_QC, type QcConfig, type Subtitle } from './types.ts'

/**
 * Cues built from word timings.
 *
 * Whisper hands back segments it chose itself, and it chose them for
 * transcription rather than for subtitling: frequently one long paragraph
 * spanning a whole answer, which then has to be split by hand. A recogniser
 * that returns per-word timings lets the boundaries be decided here, by the
 * same rules the quality checks already enforce — so the output starts inside
 * the limits instead of being dragged into them afterwards.
 *
 * The boundary rules, in the order they matter:
 *
 *  1. A change of speaker always breaks. Two people never share a cue, and
 *     that is the whole reason for asking the recogniser to diarise.
 *  2. A silence long enough to hear breaks, because that is where a viewer
 *     expects the text to change.
 *  3. A finished sentence breaks, once there is enough on screen to be worth a
 *     cue of its own.
 *  4. Length and duration are hard ceilings, applied last. A ceiling lands
 *     wherever the words run out, so the cut moves back to where the last
 *     sentence or clause ended: a cue that stops on "who are what" leaves the
 *     next one to open on "matters", and a translator handed that fragment
 *     cannot finish the sentence either.
 */

export interface TimedWord {
  text: string
  /** Seconds from the start of the recording. */
  start: number
  end: number
  /** Whatever the recogniser calls this voice. Compared, never displayed. */
  speakerId?: string | null
}

/** A pause a viewer would notice. Anything shorter is just speech rhythm. */
const PAUSE_SECONDS = 0.8

/**
 * Below this, a finished sentence is not worth a cue of its own — "Yes." would
 * flash and vanish. It waits and shares a cue with what follows.
 */
const MIN_SENTENCE_CHARS = 24

/** Sentence enders, allowing a closing quote or bracket after them. */
const SENTENCE_END = /[.!?…]["'»”’)\]]?$/

/** Where a clause ends inside a sentence: the places a speaker would breathe. */
const CLAUSE_END = /[,;:—–]["'»”’)\]]?$/

/** Characters a run of words takes on screen, one space between each. */
const charsOf = (words: TimedWord[]) => words.reduce((n, w, i) => n + (i ? 1 : 0) + w.text.length, 0)

/**
 * How many words of `group` to keep when a ceiling stops it before `next`:
 * up to its last finished sentence, else its last clause, else all of them.
 *
 * Moving back never costs a ceiling: the words moved forward have to fit with
 * `next` in both length and duration. Nor does it leave a scrap — what stays
 * fills at least a third of the budget, or the cut stays where it fell.
 */
function cutBack(group: TimedWord[], next: TimedWord, budget: number, maxDur: number): number {
  for (const end of [SENTENCE_END, CLAUSE_END]) {
    for (let keep = group.length; keep > 0; keep--) {
      const moved = group.slice(keep)
      if (charsOf(group.slice(0, keep)) < budget / 3) break
      if (moved.length > 0 && (charsOf(moved) + 1 + next.text.length > budget || next.end - moved[0].start > maxDur)) break
      if (end.test(group[keep - 1].text)) return keep
    }
  }
  return group.length
}

export function cuesFromWords(
  words: TimedWord[],
  cfg: QcConfig = DEFAULT_QC,
  fps?: number,
  /**
   * For the deaf and hard of hearing: a label naming the voice, put in front
   * of each cue where a different one starts speaking — only when there is
   * more than one voice, numbered in the order they are first heard.
   */
  speaker?: (n: number) => string,
): Subtitle[] {
  const usable = words.filter(w => w.text.trim().length > 0)
  if (usable.length === 0) return []

  // Two lines is what a viewer can read. The config may allow more for
  // vertical formats, so the budget follows it rather than assuming.
  const budget = cfg.maxChars * Math.min(2, cfg.maxLines)

  const groups: TimedWord[][] = []
  let current: TimedWord[] = []
  let length = 0

  for (const word of usable) {
    const previous = current[current.length - 1]
    const text = word.text.trim()

    // Guarded on `current.length` so a single word longer than the budget
    // still lands somewhere: opening a fresh group for it would never end.
    const wouldOverflow = current.length > 0 && length + 1 + text.length > budget
    const speakerChanged =
      previous != null && (word.speakerId ?? null) !== (previous.speakerId ?? null)
    const longPause = previous != null && word.start - previous.end >= PAUSE_SECONDS
    const tooLong = previous != null && word.end - current[0].start > cfg.maxDur
    const afterSentence =
      previous != null && SENTENCE_END.test(previous.text.trim()) && length >= MIN_SENTENCE_CHARS

    if (speakerChanged || longPause || afterSentence || wouldOverflow || tooLong) {
      // Only a ceiling moves back: the other breaks already fall where they
      // should, and words carried past a change of speaker would change voice.
      const keep = speakerChanged || longPause || afterSentence
        ? current.length
        : cutBack(current, { ...word, text }, budget, cfg.maxDur)
      groups.push(current.slice(0, keep))
      current = current.slice(keep)
      length = charsOf(current)
    }

    current.push({ ...word, text })
    length += (length === 0 ? 0 : 1) + text.length
  }
  if (current.length > 0) groups.push(current)

  const voices = [...new Set(usable.map(w => w.speakerId).filter(Boolean))]
  const label = (group: TimedWord[], i: number) => {
    const id = group[0].speakerId
    if (!speaker || voices.length < 2 || !id || (i > 0 && groups[i - 1][0].speakerId === id)) return ''
    return speaker(voices.indexOf(id) + 1) + ' '
  }

  const cues = groups.map((group, i) => ({
    index: i + 1,
    start: secToSrt(group[0].start, fps),
    end: secToSrt(group[group.length - 1].end, fps),
    // Joined with spaces, which is right for the languages this is sold into
    // and wrong for Chinese and Japanese, where words are not separated. If
    // those are ever supported, keep the recogniser's own spacing tokens
    // rather than reconstructing the gaps here.
    text: reflowText(label(group, i) + group.map(w => w.text).join(' '), cfg.maxChars, cfg.maxLines),
  }))

  return holdShortCues(cues, cfg, fps)
}

/**
 * Give a cue that would flash past a little longer on screen.
 *
 * Never at the expense of the next one: pushing an end past the following start
 * produces overlapping cues, which players either stack or drop. A cue with no
 * room to grow stays short, and the quality checks will say so.
 */
function holdShortCues(cues: Subtitle[], cfg: QcConfig, fps?: number): Subtitle[] {
  return cues.map((cue, i) => {
    const startSec = toSeconds(cue.start)
    const endSec = toSeconds(cue.end)
    if (endSec - startSec >= cfg.minDur) return cue

    const nextStart = cues[i + 1] ? toSeconds(cues[i + 1].start) : Infinity
    const wanted = Math.min(startSec + cfg.minDur, nextStart)
    return wanted > endSec ? { ...cue, end: secToSrt(wanted, fps) } : cue
  })
}

/** Local rather than imported: srtToSec tolerates junk this never produces. */
function toSeconds(srt: string): number {
  const [h, m, rest] = srt.split(':')
  const [s, ms] = rest.split(',')
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000
}

/**
 * How long the material runs, from the first cue to the last.
 *
 * This is what a subtitle file is billed by when it arrived as a file rather
 * than as audio: there is no recording to measure, but the timecodes describe
 * the same thing the recording would have — the span of the material the work
 * covers.
 *
 * The span, not the sum of the cues. Silence between them is still material:
 * a documentary with long wordless stretches is not a shorter job than a
 * dialogue-heavy one of the same length, and charging by speech would say so.
 *
 * Defensive about its input because it reads `data` out of jsonb, which is
 * free-form and has held every shape this product has ever had. A file it
 * cannot measure is worth zero rather than an exception: refusing to translate
 * because the duration could not be computed would turn a billing detail into
 * an outage.
 */
export function materialSeconds(subs: unknown): number {
  if (!Array.isArray(subs) || subs.length === 0) return 0

  let first = Infinity
  let last = 0
  for (const cue of subs) {
    const start = looksLikeTimecode(cue?.start) ? tcToMs(cue.start) : null
    const end = looksLikeTimecode(cue?.end) ? tcToMs(cue.end) : null
    if (start !== null) first = Math.min(first, start)
    if (end !== null) last = Math.max(last, end)
  }

  if (!Number.isFinite(first) || last <= first) return 0
  return Math.round((last - first) / 1000)
}
