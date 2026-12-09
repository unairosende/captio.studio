import type { Subtitle } from './types.ts'
import type { Translations } from './data.ts'

/**
 * Translations written from an original that has changed since.
 *
 * Each translated cue carries `sourceKey`: a short key of the original's words
 * when it was written. When the original's words no longer give that key, the
 * translation says something the original no longer does, and the editor
 * offers to write it again. A key rather than the text itself because every
 * save is a version, and a copy of the original beside every translated line
 * would double what each version stores.
 */

/** Spacing and line breaks are layout, not words: a reflow changes neither the key nor the comparison. */
const words = (text: string) => text.replace(/\s+/g, ' ').trim()

export const sameWords = (a: string, b: string) => words(a) === words(b)

/** The original's words as a short key (FNV-1a, 32 bits). */
export function sourceKey(text: string): string {
  const t = words(text)
  let h = 0x811c9dc5
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/** The cues of `track` whose original has changed since they were written. Blank ones say nothing, so none are. */
export function staleIn(source: readonly Subtitle[], track: readonly Subtitle[]): Set<number> {
  const now = new Map(source.map(c => [c.index, sourceKey(c.text)]))
  const out = new Set<number>()
  for (const c of track) {
    if (c.sourceKey === undefined || !c.text.trim()) continue
    const key = now.get(c.index)
    if (key !== undefined && key !== c.sourceKey) out.add(c.index)
  }
  return out
}

/**
 * Before the original of cue `index` changes from `before`: give its key to
 * the translations of it that have none.
 *
 * Those were translated before translations carried one, or imported, and
 * until now they matched `before` as far as anyone can tell. Without this an
 * edit to the original of an older sequence would never make anything stale.
 * Unchanged objects come back where nothing needed a key.
 */
export function keyBeforeEdit(translations: Translations, index: number, before: string): Translations {
  let changed = false
  const out: Translations = {}
  for (const [lang, track] of Object.entries(translations)) {
    out[lang] = track.map(c => {
      if (c.index !== index || c.sourceKey !== undefined || !c.text.trim()) return c
      changed = true
      return { ...c, sourceKey: sourceKey(before) }
    })
  }
  return changed ? out : translations
}
