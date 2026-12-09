import { substitutions } from './corrections.ts'
import { trackIn, type SequenceCues } from './data.ts'
import { sameWords } from './stale.ts'
import type { Subtitle } from './types.ts'

/**
 * What a project learns by itself from the team's corrections, beside the
 * glossary somebody typed.
 *
 * Two kinds, both read from what a save changed. A name put right in the
 * transcription is a spelling: the next transcription is respelled on arrival
 * and the recogniser is told to expect it. A term rendered differently from
 * the machine in a translation is a rendering, for that language only: the
 * next translation is asked to use it. Spellings are read off the text; which
 * correction is terminology and which is style takes judgement, so renderings
 * are found by a model (lib/ai/learn.ts) and only kept if the words are there.
 *
 * Kept apart from the glossary, and below it: the editor saves its copy of the
 * glossary whole, so anything the server wrote into it meanwhile would be
 * erased, and a term somebody typed is a decision where a learned one is an
 * inference.
 */
export interface LearnedTerm {
  /** As the original writes it. */
  term: string
  /** For a spelling: how the transcription wrote it before somebody put it right. */
  variants?: string[]
  /** For a rendering: the language it is for… */
  lang?: string
  /** …and how the team renders the term in it. */
  translation?: string
  /** When it was last learned. The oldest go first when the list is full. */
  at: string
}

/** As many as a glossary may hold: past this the oldest are forgotten. */
export const MAX_LEARNED = 200
/** As many misspellings as a glossary entry may list. */
const MAX_VARIANTS = 20

const fold = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

/** One learned term per spelling, and per language for a rendering. Also what «Olvidar» sends. */
export const learnedKey = (t: Pick<LearnedTerm, 'term' | 'lang'>): string => `${t.lang ?? ''}:${fold(t.term)}`

/** The lines a save wrote: text the track did not have anywhere before it. */
function written(before: readonly Subtitle[] = [], after: readonly Subtitle[] = []): Subtitle[] {
  const had = new Set(before.map(c => fold(c.text ?? '')))
  return after.filter(c => c.text?.trim() && !had.has(fold(c.text)))
}

/**
 * Names a save put right in the transcription: what the recogniser wrote and
 * what the line says now, as `nameFixed` reads them — only a correction
 * written with a capital, since "a ver" for "haber" is right once and wrong
 * everywhere else. Nothing a glossary or an earlier lesson already knows.
 */
export function spellingsLearned(
  before: SequenceCues,
  after: SequenceCues,
  known: readonly { term?: string; variants?: string[] }[] = [],
): { term: string; variants: string[] }[] {
  const seen = new Set(known.flatMap(e => [...(e?.variants ?? [])]).map(fold).filter(Boolean))
  const terms = new Set(known.map(e => fold(e?.term ?? '')).filter(Boolean))
  const out = new Map<string, { term: string; variants: string[] }>()
  for (const cue of written(before.subtitles, after.subtitles)) {
    if (!cue.machine) continue
    for (const { from, to } of substitutions(cue.machine, cue.text)) {
      // A variant already filed, or a term somebody chose to write that way.
      if (!/\p{Lu}/u.test(to) || seen.has(fold(from)) || terms.has(fold(from))) continue
      seen.add(fold(from))
      const entry = out.get(fold(to)) ?? { term: to, variants: [] }
      entry.variants.push(from)
      out.set(fold(to), entry)
    }
  }
  return [...out.values()]
}

/** A translated line somebody changed from what the machine wrote, with the line it translates. */
export interface Correction {
  lang: string
  source: string
  machine: string
  text: string
}

/**
 * The translations a save corrected: written in it, and no longer what the
 * machine wrote. A reflow is not a correction.
 */
export function correctionsIn(before: SequenceCues, after: SequenceCues): Correction[] {
  const source = new Map(after.subtitles.map(s => [s.index, s.text]))
  const out: Correction[] = []
  for (const [lang, track] of Object.entries(after.translations)) {
    for (const cue of written(trackIn(before.translations, lang), track)) {
      if (cue.machine === undefined || sameWords(cue.machine, cue.text)) continue
      const line = source.get(cue.index)
      if (line?.trim()) out.push({ lang, source: line, machine: cue.machine, text: cue.text })
    }
  }
  return out
}

/**
 * The list with new lessons in it. A spelling learned again gathers its
 * variants; a rendering learned again is replaced, because the team's latest
 * word on a term is the one that stands. Either moves to the end, the newest,
 * and past `max` the oldest are dropped.
 */
export function mergeLearned(
  list: readonly LearnedTerm[],
  fresh: readonly Omit<LearnedTerm, 'at'>[],
  at: string,
  max = MAX_LEARNED,
): LearnedTerm[] {
  const byKey = new Map(list.map(t => [learnedKey(t), t]))
  for (const f of fresh) {
    if (!f.term?.trim()) continue
    const key = learnedKey(f)
    const prev = byKey.get(key)
    byKey.delete(key)
    if (f.lang) {
      byKey.set(key, { term: f.term, lang: f.lang, translation: f.translation ?? '', at })
    } else {
      const variants = [...(prev?.variants ?? [])]
      for (const v of f.variants ?? []) if (!variants.some(w => fold(w) === fold(v))) variants.push(v)
      byKey.set(key, { term: prev?.term ?? f.term, variants: variants.slice(-MAX_VARIANTS), at })
    }
  }
  return [...byKey.values()].slice(-max)
}

/**
 * Learned terms as glossary entries, marked learned: with a language, the
 * renderings for it; without one, the spellings. Pass them after the typed
 * glossaries, which win any term both name.
 */
export function learnedGlossary(
  list: readonly LearnedTerm[] = [],
  lang?: string,
): { term: string; translation?: string; variants?: string[]; learned: true }[] {
  return lang
    ? list.filter(t => t.lang === lang && t.translation).map(t => ({ term: t.term, translation: t.translation, learned: true as const }))
    : list.filter(t => !t.lang && t.variants?.length).map(t => ({ term: t.term, variants: t.variants, learned: true as const }))
}
