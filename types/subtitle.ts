export interface Subtitle {
  index: number
  start: string // HH:MM:SS,mmm
  end: string
  text: string
  /** What the machine wrote, before anybody corrected it. See lib/subtitles/types.ts. */
  machine?: string
  /** On a translation: a key of the original it was written from. See lib/subtitles/stale.ts. */
  sourceKey?: string
  /** On the original: what the recogniser heard, when Claude's pass changed it. See lib/subtitles/types.ts. */
  heard?: string
}

export type TranslationStore = Record<string, Subtitle[]>
export type BackTranslationStore = Record<string, Subtitle[]>

export type OutputMode = 'horizontal' | 'vertical'
export type ViewMode = 'list' | 'compare'

export interface Plan {
  id: 'individual' | 'team'
  name: string
  /** Euros a month. The plans are sold in the customer's currency, not ours. */
  price: number
  /**
   * Minutes of source material a month.
   *
   * Charged once per piece of material, however many languages it is then
   * translated into — see db/migrations/0008. That is what makes "every
   * language included" a promise the data model keeps rather than a line of
   * marketing somebody has to remember not to contradict.
   */
  monthlyMediaMinutes: number
  seats: number
  stripePriceId: string
}
