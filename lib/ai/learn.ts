import Anthropic from '@anthropic-ai/sdk'

import type { Correction } from '../subtitles/learned.ts'
import { escapeRe } from '../subtitles/qc.ts'
import { CLAUDE_MODEL } from './claude.ts'

/**
 * Which corrections to a translation are terminology, read by a model.
 *
 * A translator changing "vineyard" to "estate" made a decision the next reel
 * should follow; changing the word order made one only that line needed. The
 * difference takes judgement, so a model reads it — and is then checked word
 * for word, because a term the line does not contain is one it made up.
 */

/** Corrections one call reads: a save's worth, never a film's. */
export const MAX_CORRECTIONS = 30
/** Longer than this is a phrase somebody rewrote, not a term. */
const MAX_TERM_CHARS = 60
const MAX_TERM_WORDS = 6

const fold = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

/** Whether `needle` is in `hay` as whole words, case and spacing aside. */
function contains(hay: string, needle: string): boolean {
  const words = fold(needle).split(' ').map(escapeRe).join('\\s+')
  return new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, 'iu').test(hay)
}

const short = (s: string): boolean => !!s && s.length <= MAX_TERM_CHARS && s.split(/\s+/).length <= MAX_TERM_WORDS

export function buildTermPrompt(target: string, corrections: readonly Correction[]): string {
  return [
    `A subtitling team corrected some machine translations into ${target}. Each item below gives the original line (source), what the machine wrote (machine) and what the translator kept (final).`,
    '',
    'Find the terminology decisions in these corrections: names, brands, technical or domain terms and fixed expressions that the translator rendered differently from the machine, and would want rendered the same way in every later subtitle.',
    '',
    'Leave out everything else — most corrections are not terminology: grammar, word order, tone, shortening a line to read faster, a rephrasing that only suits its own line, and any word the machine already had right.',
    '',
    'Return ONLY a JSON array, no markdown: [{"n": <item number>, "term": "<words copied exactly from that item\'s source>", "translation": "<words copied exactly from that item\'s final>"}]. A few words each at most. Return [] if there is none.',
    '',
    // One JSON object per line: whatever a subtitle says, it stays a value.
    ...corrections.map((c, i) => JSON.stringify({ n: i + 1, source: c.source, machine: c.machine, final: c.text })),
  ].join('\n')
}

/**
 * The terms the model found, kept only where the words are where it says: the
 * term in that item's source, the rendering in what the translator kept and
 * not already in what the machine wrote. Anything else, malformed included, is
 * dropped without a word — learning is a bonus, never a reason to fail a save.
 */
export function parseTerms(text: string, corrections: readonly Correction[]): { term: string; translation: string }[] {
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []

  const out = new Map<string, { term: string; translation: string }>()
  for (const item of raw) {
    const { n, term, translation } = (item ?? {}) as Record<string, unknown>
    const c = typeof n === 'number' ? corrections[n - 1] : undefined
    if (!c || typeof term !== 'string' || typeof translation !== 'string') continue
    const t = term.trim()
    const tr = translation.trim()
    if (!short(t) || !short(tr)) continue
    if (!contains(c.source, t) || !contains(c.text, tr) || contains(c.machine, tr)) continue
    out.set(fold(t), { term: t, translation: tr })
  }
  return [...out.values()]
}

/** Ask Claude. Empty when it is not configured or will not answer: see `parseTerms`. */
export async function extractTerms(
  target: string,
  corrections: readonly Correction[],
): Promise<{ term: string; translation: string }[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  const some = corrections.slice(-MAX_CORRECTIONS)
  if (!apiKey || !some.length) return []

  // One retry, so a lesson missed costs at most two minutes of the save's function.
  const client = new Anthropic({ apiKey, timeout: 60_000, maxRetries: 1 })
  const res = await client.messages.create({
    model: CLAUDE_MODEL,
    // Thinking is billed inside this; the answer itself is a short list.
    max_tokens: 8_000,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: buildTermPrompt(target, some) }],
  })
  if (res.stop_reason === 'refusal') return []
  return parseTerms(res.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join(''), some)
}
