import { escapeRe } from './qc.ts'

/** The two fields of a glossary entry the transcription cares about. */
interface Spelling {
  term?: string
  variants?: string[]
}

/** How a spelling is compared: case and spacing are not what makes it wrong. */
const fold = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * The glossary in force: the project's terms, then its client's, then the
 * organisation's, each for whatever the narrower lists do not name themselves.
 *
 * The narrower list wins a clash because it is the narrower decision — a
 * campaign may have a reason to depart from the house spelling. Coming first
 * also makes it win `compileVariants`, where the first entry to claim a
 * variant keeps it. Pass them narrowest first.
 */
export function mergeGlossaries<T extends Spelling>(...lists: (readonly T[] | null | undefined)[]): T[] {
  const named = new Set<string>()
  const out: T[] = []
  for (const list of lists) {
    const fresh = (list ?? []).filter(e => !named.has(fold(e?.term ?? '')))
    for (const e of fresh) if (e?.term) named.add(fold(e.term))
    out.push(...fresh)
  }
  return out
}

/**
 * Respell what the glossary lists as a misspelling, as one pass over the text.
 *
 * Compiled once per transcription rather than per cue, like `compileGlossary`.
 * The variants go into a single alternation, longest first, so "Capccio Studio"
 * is respelled whole before "Capccio" can take half of it — and so a term just
 * written in is never read again by a second, shorter variant.
 *
 * Case-insensitive on purpose: the recogniser capitalises by sentence position,
 * and "capccio" mid-sentence is the same mistake as "Capccio" at the start.
 * Words inside a variant match across any whitespace, line breaks included, so
 * the caller must reflow whatever it changes.
 */
export function compileVariants(entries: readonly Spelling[] = []): (text: string) => string {
  const canonical = new Map<string, string>()
  for (const entry of entries) {
    const term = entry?.term?.trim()
    if (!term) continue
    for (const variant of entry.variants ?? []) {
      const key = fold(variant)
      // First entry wins when two claim the same misspelling; the panel lists them in order.
      if (key && !canonical.has(key)) canonical.set(key, term)
    }
  }
  if (!canonical.size) return text => text

  const alternatives = [...canonical.keys()]
    .sort((a, b) => b.length - a.length)
    .map(key => key.split(' ').map(escapeRe).join('\\s+'))
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}])`, 'giu')

  return text => text.replace(re, match => canonical.get(fold(match)) ?? match)
}

/**
 * The glossary with one more misspelling filed under its term: added to the
 * entry that already writes the term that way, or as a new entry when none does.
 * Unchanged when the entry already lists it.
 */
export function addVariant<T extends Spelling & { term: string }>(
  entries: readonly T[],
  term: string,
  variant: string,
): (T | { term: string; variants: string[] })[] {
  const at = entries.findIndex(e => fold(e?.term ?? '') === fold(term))
  if (at === -1) return [...entries, { term: term.trim(), variants: [variant.trim()] }]

  const entry = entries[at]
  if ((entry.variants ?? []).some(v => fold(v) === fold(variant))) return [...entries]
  return entries.map((e, i) => (i === at ? { ...e, variants: [...(e.variants ?? []), variant.trim()] } : e))
}

/** Scribe's limits on one keyterm: under 50 characters, at most five words, none of these. */
const KEYTERM_MAX_CHARS = 50
const KEYTERM_MAX_WORDS = 5
const KEYTERM_FORBIDDEN = /[<>{}[\]\\]/
const MAX_KEYTERMS = 1_000

/**
 * The glossary as Scribe keyterms: what the recogniser should expect to hear.
 *
 * Only the terms. A term is spelt in the language of the audio; a translation
 * is a word nobody in it says, and a variant is the spelling this exists to
 * prevent. A term outside Scribe's limits is left out rather than sent — it
 * still governs the translation, it just cannot steer the ear.
 */
export function keyterms(entries: readonly Spelling[] = []): string[] {
  const out = new Set<string>()
  for (const entry of entries) {
    const term = entry?.term?.trim().replace(/\s+/g, ' ') ?? ''
    if (!term || term.length >= KEYTERM_MAX_CHARS || KEYTERM_FORBIDDEN.test(term)) continue
    if (term.split(' ').length > KEYTERM_MAX_WORDS) continue
    out.add(term)
  }
  return [...out].slice(0, MAX_KEYTERMS)
}
