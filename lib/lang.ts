import { LANG_CODES } from './providers.ts'

/**
 * Languages as the interface says them, and a sequence in one line.
 *
 * `Spanish` becomes `ES`, a bare code becomes itself in capitals, and anything
 * else stays as written. The one line — «8 cues · ES → EN · FR» — is what the
 * project page and the client's list of sequences both print, so it is written
 * once, here, rather than once in each.
 */
export const shortLang = (lang: string): string =>
  (Object.hasOwn(LANG_CODES, lang) ? LANG_CODES[lang] : undefined) ?? resolveLanguage(lang)?.code.toUpperCase() ?? (lang.length <= 3 ? lang.toUpperCase() : lang)

/** Language names are a word or two; anything longer is not one of ours. */
export const MAX_LANG = 64

/** What every language picker offers before anyone types: the ones the office works in. */
export const DEFAULT_LANGS = ['English', 'Spanish', 'French', 'German', 'Italian', 'Catalan']

/** ISO 639-1, the codes ElevenLabs takes as `language_code`. Names come from Intl, not from here. */
const ISO_639_1 = (
  'aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ' +
  'ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ' +
  'ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi ' +
  'mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw ' +
  'sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ' +
  'ur uz ve vi vo wa wo xh yi yo za zh zu'
).split(' ')

/** What people here call a language and Intl does not. Keys are folded, like everything typed. */
const ALIASES: Record<string, string> = {
  castellano: 'es', valenciano: 'ca', vasco: 'eu', holandes: 'nl', mandarin: 'zh', farsi: 'fa',
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase()

let byName: Map<string, string> | undefined

/** Every way of writing a language this file knows — English and Spanish names, aliases — to its code. */
function names(): Map<string, string> {
  if (byName) return byName
  byName = new Map(Object.entries(ALIASES))
  for (const locale of ['en', 'es']) {
    const intl = new Intl.DisplayNames([locale], { type: 'language' })
    for (const code of ISO_639_1) {
      const name = intl.of(code)
      if (name && name !== code) byName.set(fold(name), code)
    }
  }
  // The names sequences were saved with before this list existed, 'Chinese (Simplified)' among them.
  for (const [name, code] of Object.entries(LANG_CODES)) byName.set(fold(name), code.toLowerCase())
  return byName
}

/**
 * A language as somebody typed it — «euskera», «Gallego», «fr» — as the English
 * name the app stores and prompts with, and its ISO code. Null when it is not
 * a language this file can name; the caller decides whether that text is still
 * worth sending as written.
 */
export function resolveLanguage(input: string): { name: string; code: string } | null {
  const key = fold(input)
  let code = names().get(key) ?? (ISO_639_1.includes(key) ? key : undefined)
  // ISO 639-3 — 'spa', as a transcriber may report it — is the same language under its longer code.
  if (!code && /^[a-z]{3}$/.test(key)) {
    const short = Intl.getCanonicalLocales(key)[0]
    if (ISO_639_1.includes(short)) code = short
  }
  if (!code) return null
  // A language saved under its old name keeps it, so one sequence never holds 'Chinese' and 'Chinese (Simplified)'.
  const saved = Object.keys(LANG_CODES).find(name => LANG_CODES[name].toLowerCase() === code)
  return { name: saved ?? new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? input.trim(), code }
}

/** A language as the interface says it, in Spanish. Text it cannot name stays as written. */
export function langLabel(lang: string): string {
  if (lang === 'Auto-detect') return 'Detectar automáticamente'
  const code = resolveLanguage(lang)?.code
  if (code === 'es') return 'Castellano'
  const name = code && new Intl.DisplayNames(['es'], { type: 'language' }).of(code)
  return name ? name[0].toLocaleUpperCase('es') + name.slice(1) : lang
}

/** The source language, or null while it is still to be detected. */
export const knownSource = (lang: string | null): string | null =>
  lang && lang !== 'Auto-detect' ? lang : null

/**
 * A project's languages as a subtitler says them: `ES → EN · FR`. The source
 * only when every sequence shares one known source; mixed ones would make the
 * arrow lie.
 */
export function projectLangs(p: { source_langs: string[]; target_langs: string[] }): string {
  const sources = [...new Set(p.source_langs.map(knownSource).filter((l): l is string => !!l))]
  const from = sources.length === 1 ? shortLang(sources[0]) : null
  const targets = p.target_langs.map(shortLang).join(' · ')
  return from && targets ? `${from} → ${targets}` : (from ?? targets)
}

export function describeSequence(q: { cue_count: number; source_lang: string | null; target_langs: string[] }): string {
  const src = knownSource(q.source_lang)
  const from = src ? shortLang(src) : null
  const targets = q.target_langs.map(shortLang).join(' · ')
  const langs = from && targets ? `${from} → ${targets}` : (from ?? targets)
  return [`${q.cue_count.toLocaleString('es-ES')} cues`, langs].filter(Boolean).join(' · ')
}
