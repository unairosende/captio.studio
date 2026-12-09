import type { Subtitle } from '../subtitles/types.ts'

/** A subtitle next to a batch: shown to the model for continuity, never translated. */
export interface Neighbour {
  n: number
  source: string
  /** What it already reads in the target language, when that is known. */
  translation?: string
}

/** Before a batch: enough to finish the sentence the batch starts in the middle of. */
const BEFORE = 3
/** After it: enough to see where the batch's last sentence is going. */
const AFTER = 2

/**
 * The subtitles either side of a batch, taken from the stored track.
 *
 * Each batch is its own request, so without these the first line of a batch
 * is translated with no idea how the sentence it ends began — and a sentence
 * cut at a batch boundary comes back as two halves that do not join. The
 * translations come from `translated`, the lines already done in this
 * language, wherever the caller found them.
 */
export function neighbours(
  track: Subtitle[],
  numbers: number[],
  translated: (n: number) => string | undefined,
): { before: Neighbour[]; after: Neighbour[] } {
  const first = Math.min(...numbers)
  const last = Math.max(...numbers)
  const ordered = [...track].sort((a, b) => a.index - b.index)
  const at = (c: Subtitle): Neighbour => {
    const translation = translated(c.index)
    return { n: c.index, source: c.text, ...(translation ? { translation } : {}) }
  }
  const usable = (c: Subtitle) => c.text.trim() !== ''
  return {
    before: ordered.filter(c => c.index < first && usable(c)).slice(-BEFORE).map(at),
    after: ordered.filter(c => c.index > last && usable(c)).slice(0, AFTER).map(c => ({ n: c.index, source: c.text })),
  }
}
