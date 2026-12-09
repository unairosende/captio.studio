import type { TimedWord } from './cues.ts'

/**
 * A transcript somebody already has, timed against the speech it transcribes.
 *
 * Now and then the text arrives before the subtitles do: the client's own
 * transcript, a script. Retyping it from a fresh transcription throws away the
 * one version somebody already checked, so the text is kept word for word and
 * only its timing is borrowed — from the words the recogniser heard, which are
 * the same words, give or take a mishearing. The two lists are lined up the
 * way a diff lines up two files (an alignment that pays for every word it
 * cannot pair), and each word of the text takes the time of the word heard
 * opposite it. What comes out is words with timings: cues.ts cuts them by the
 * same rules as a transcription, so the result starts inside the limits.
 *
 * The text and the speech rarely agree exactly. A misheard word still sits
 * opposite its right spelling and lends it its time. A word the text has and
 * the recogniser missed is spread over the moment around it. A stretch of text
 * nobody says — a transcript of the whole interview against a cut of it —
 * has no moment to spread over, and is left out rather than flashed on screen
 * in a fifth of a second; the caller says how many words that was.
 */

export interface Aligned {
  /** The text's words, in order, each timed. Words nobody says are not here. */
  words: TimedWord[]
  /** Words of the text paired with the very same word heard: how much the two agree. */
  matched: number
  /** Words of the text, after labels and timecodes are taken out. */
  total: number
  /** Words of the text left out because nothing in the audio says them. */
  unheard: number
}

interface Token {
  /** As it will be shown: the word with its punctuation. */
  text: string
  /** As it is compared: lower case, no accents, letters and digits only. */
  key: string
  /** Who says it, when the text names its speakers. */
  speaker: string | null
}

/**
 * A speaker's name at the start of a line, the way transcripts write turns:
 * «JUAN:», «María López:», «Speaker 1 (00:01:05):». Up to three capitalised
 * words, so «Juan dijo: …» is speech and stays.
 */
const LABEL = /^\s*(?:[-–—]\s*)?(\p{Lu}[\p{L}\d.'’-]*(?:\s+(?:\p{Lu}[\p{L}\d.'’-]*|\d+)){0,2})\s*(?:\([^)]*\))?\s*:(?:\s+|$)/u

/** A timecode a transcription service wrote into the text: «[00:01:23]», «(1:05)». */
const TIMECODE = /[[(]?\b\d{1,2}:\d{2}(?::\d{2})?(?:[.,:]\d{1,3})?\b[\])]?/g

/** What a word is compared as, so «Qué,» and «que» are the same word heard. */
export function wordKey(word: string): string {
  return word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/**
 * The text as words, without what is not spoken: speakers' names at the start
 * of a turn, which become who says the words after them, and timecodes.
 * Punctuation standing on its own — a dash, an ellipsis — rides with a word.
 */
export function textWords(text: string): Token[] {
  const out: Token[] = []
  let speaker: string | null = null
  let pending = ''
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(TIMECODE, ' ')
    const label = line.match(LABEL)
    if (label) {
      speaker = label[1].trim()
      line = line.slice(label[0].length)
    }
    for (const w of line.split(/\s+/)) {
      if (!w) continue
      const key = wordKey(w)
      if (!key) {
        if (out.length) out[out.length - 1].text += ` ${w}`
        else pending = pending ? `${pending} ${w}` : w
        continue
      }
      out.push({ text: pending ? `${pending} ${w}` : w, key, speaker })
      pending = ''
    }
  }
  return out
}

/** Scores of the alignment: a word paired with itself pays, anything else costs. */
const MATCH = 2
const MISMATCH = -1
const GAP = -1
const NEG = -1_000_000_000

/**
 * How many cells the table may have before it is narrowed to a band around
 * the diagonal. A few minutes of speech fits whole; an hour against an hour is
 * some eighty million cells, and a band of a thousand words either side of
 * where the text should be is room for any drift two versions of one speech
 * have.
 *
 * shortcut: a text far longer than the speech (a two-hour transcript against a
 * one-hour video) can drift out of the band and pair badly; split the text if
 * that shows up.
 */
const MAX_CELLS = 24_000_000

/**
 * Which heard word each word of the text sits opposite, or -1.
 *
 * Global for the text, free at both ends for the speech: what is said before
 * the text begins or after it ends costs nothing, and every word of the text
 * has to be accounted for.
 */
export function pairWords(text: string[], heard: string[]): Int32Array {
  const n = text.length
  const m = heard.length
  const pair = new Int32Array(n).fill(-1)
  if (!n || !m) return pair

  const width = n * (m + 1) <= MAX_CELLS ? m : Math.max(64, Math.floor(MAX_CELLS / (2 * n)))
  const lo = new Int32Array(n + 1)
  const hi = new Int32Array(n + 1)
  const offset = new Int32Array(n + 2)
  for (let i = 1; i <= n; i++) {
    const centre = Math.round((i * m) / n)
    lo[i] = Math.max(0, centre - width)
    hi[i] = Math.min(m, centre + width)
    offset[i + 1] = offset[i] + hi[i] - lo[i] + 1
  }

  // 0: paired with the heard word, 1: a text word nobody said, 2: a heard word the text does not have.
  const move = new Uint8Array(offset[n + 1])
  let prev = new Int32Array(m + 1) // the speech before the text starts is free
  let cur = new Int32Array(m + 1)
  for (let i = 1; i <= n; i++) {
    cur.fill(NEG)
    const t = text[i - 1]
    for (let j = lo[i]; j <= hi[i]; j++) {
      let best = prev[j] + GAP
      let how = 1
      if (j > 0) {
        const diagonal = prev[j - 1] + (t === heard[j - 1] ? MATCH : MISMATCH)
        if (diagonal >= best) { best = diagonal; how = 0 }
        if (j > lo[i] && cur[j - 1] + GAP > best) { best = cur[j - 1] + GAP; how = 2 }
      }
      cur[j] = best
      move[offset[i] + j - lo[i]] = how
    }
    ;[prev, cur] = [cur, prev]
  }

  // What is said after the text ends is free too: finish wherever scores best.
  let j = lo[n]
  for (let k = lo[n]; k <= hi[n]; k++) if (prev[k] > prev[j]) j = k
  for (let i = n; i > 0;) {
    const how = move[offset[i] + j - lo[i]]
    if (how === 0) pair[--i] = --j
    else if (how === 1) i--
    else j--
  }
  return pair
}

/** Below this, a run of unpaired words is something somebody may have dropped saying, and is kept. */
const UNHEARD_RUN = 3
/** Less time than this per word, and a run of them was never said. */
const MIN_WORD_SECONDS = 0.1

/** The text's words, timed by the words heard. */
export function alignText(text: string, heard: readonly TimedWord[]): Aligned {
  const tokens = textWords(text)
  const spoken = heard.filter(w => wordKey(w.text))
  const pair = pairWords(tokens.map(t => t.key), spoken.map(w => wordKey(w.text)))
  const named = tokens.some(t => t.speaker !== null)

  const timed: (TimedWord | null)[] = tokens.map((t, i) => {
    const h = pair[i] >= 0 ? spoken[pair[i]] : null
    return h ? { text: t.text, start: h.start, end: h.end, speakerId: named ? t.speaker : h.speakerId ?? null } : null
  })
  let matched = 0
  tokens.forEach((t, i) => { if (pair[i] >= 0 && t.key === wordKey(spoken[pair[i]].text)) matched++ })

  // The words in between, spread over the time between the words either side.
  let unheard = 0
  for (let i = 0; i < tokens.length;) {
    if (timed[i]) { i++; continue }
    let k = i
    while (k < tokens.length && !timed[k]) k++
    const from = i > 0 ? timed[i - 1]!.end : spoken[0]?.start ?? 0
    const to = k < tokens.length ? timed[k]!.start : spoken.at(-1)?.end ?? from
    const run = tokens.slice(i, k)
    if (run.length >= UNHEARD_RUN && to - from < run.length * MIN_WORD_SECONDS) {
      unheard += run.length
    } else {
      const chars = run.reduce((sum, t) => sum + t.text.length, 0)
      const voice = named ? null : (timed[i - 1]?.speakerId ?? timed[k]?.speakerId ?? null)
      let at = from
      run.forEach((t, r) => {
        const end = at + ((to - from) * t.text.length) / chars
        timed[i + r] = { text: t.text, start: at, end, speakerId: named ? t.speaker : voice }
        at = end
      })
    }
    i = k
  }

  return {
    words: timed.filter((w): w is TimedWord => w !== null),
    matched,
    total: tokens.length,
    unheard,
  }
}
