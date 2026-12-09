import { pairWords, textWords, wordKey } from './align.ts'
import type { TimedWord } from './cues.ts'
import { secToSrt, srtToSec } from './timecode.ts'
import { DEFAULT_FPS, type Subtitle } from './types.ts'

/**
 * A finished track carried over to a new cut of its film.
 *
 * Shots get trimmed, added and moved after the subtitles are done. The cues
 * still say the right words; only where those words fall has changed, and the
 * new cut's transcription says where. So the text of the cues is lined up with
 * the words heard in the new cut (align.ts), and each cue moves in one piece by
 * however far its words moved: its text, its line breaks, its translations and
 * its hand-made timing stay as they were.
 *
 * One alignment cannot see a moved scene: it pairs words in order, so a scene
 * that now plays later is left unpaired on both sides. What it left is aligned
 * again — each run of cues still without a place against each stretch of the
 * new cut nobody has claimed — until nothing more is found. Where a run lands
 * is decided by its words, not by single ones: an alignment pairs any "de"
 * with any "de" on its way through a gap, so a cue counts only when enough of
 * its words agree on how far it moved, and a stretch of cues counts only when
 * it holds at least one cue that is sure.
 *
 * shortcut: a cue's old words are placed in it by length, so a hand-timed cue
 * that starts before its first word lands on that word instead; a few frames.
 * Transcribing the old cut too would measure it, at a second transcription.
 */

export interface Recut {
  /** Where each cue goes, by its number: every cue, found or not. */
  times: Map<number, { start: string; end: string }>
  /** Cues whose words the new cut does not say: placed beside the cue before them, for a person to decide. */
  missing: number[]
  /** Words of the cues found opposite the very same word heard… */
  matched: number
  /** …out of all their words: how far the track is what is said at all. */
  total: number
}

/** How far two cues' moves may differ and still be one stretch of the edit. */
const TOLERANCE = 0.5
/** Words that must agree on a move for a cue to be sure of it. */
const SURE = 3
/** Rounds of looking for what the last one left. A scene moved inside a moved scene is three. */
const MAX_PASSES = 6

interface Word {
  key: string
  /** Which cue it belongs to, by place in the track. */
  cue: number
  /** Where it began in the old cut, estimated from where it sits in its cue. */
  at: number
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Runs of consecutive numbers where `keep` holds, as [from, to] both included. */
function runs(length: number, keep: (i: number) => boolean): [number, number][] {
  const out: [number, number][] = []
  for (let i = 0; i < length; i++) {
    if (!keep(i)) continue
    let k = i
    while (k + 1 < length && keep(k + 1)) k++
    out.push([i, k])
    i = k
  }
  return out
}

export function recut(cues: Subtitle[], heard: readonly TimedWord[], opts: { fps?: number; duration?: number } = {}): Recut {
  const fps = opts.fps ?? DEFAULT_FPS
  const spoken = heard.filter(w => wordKey(w.text))
  const keys = spoken.map(w => wordKey(w.text))

  // Every cue's words, each where it would have started in the old cut.
  const words: Word[] = []
  const first: number[] = []
  cues.forEach((c, i) => {
    first.push(words.length)
    const tokens = textWords(c.text)
    const start = srtToSec(c.start)
    const span = srtToSec(c.end) - start
    const chars = tokens.reduce((n, t) => n + t.text.length + 1, 0)
    let before = 0
    for (const t of tokens) {
      words.push({ key: t.key, cue: i, at: start + (span * before) / chars })
      before += t.text.length + 1
    }
  })
  first.push(words.length)

  const shift: (number | null)[] = cues.map(() => null)
  const claimed = new Uint8Array(spoken.length)
  let matched = 0

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const open = runs(cues.length, i => shift[i] === null && first[i + 1] > first[i])
    const free = runs(spoken.length, j => !claimed[j]).filter(([a, b]) => b > a)
    if (!open.length || !free.length) break
    let found = false

    for (const [from, to] of open) {
      const ws = words.slice(first[from], first[to + 1])
      // The stretch of the new cut where most of this run's words are.
      let best: { at: number; pair: Int32Array; hits: number } | null = null
      for (const [a, b] of free) {
        const pair = pairWords(ws.map(w => w.key), keys.slice(a, b + 1))
        let hits = 0
        pair.forEach((j, k) => { if (j >= 0 && !claimed[a + j] && ws[k].key === keys[a + j]) hits++ })
        if (!best || hits > best.hits) best = { at: a, pair, hits }
      }
      if (!best || best.hits < 2) continue

      // How far each cue of the run moved, by the words that agree on it.
      const moves = new Map<number, { by: number; exact: number; sure: boolean; heard: number[] }>()
      for (let i = from; i <= to; i++) {
        const ds: { d: number; j: number; k: number }[] = []
        for (let k = first[i] - first[from]; k < first[i + 1] - first[from]; k++) {
          const j = best.at + best.pair[k]
          if (best.pair[k] >= 0 && !claimed[j] && ws[k].key === keys[j]) ds.push({ d: spoken[j].start - ws[k].at, j, k })
        }
        if (!ds.length) continue
        const by = median(ds.map(x => x.d))
        const agree = ds.filter(x => Math.abs(x.d - by) <= TOLERANCE)
        const count = first[i + 1] - first[i]
        // A one- or two-word line can agree with itself at most that much.
        const sure = agree.length >= Math.min(SURE, count) && agree.length * 2 >= count
        // The first word starts where the cue does, not somewhere estimated:
        // when it was heard, it says the move to the frame.
        const exact = agree[0]?.k === first[i] - first[from] ? agree[0].d : by
        if (agree.length >= Math.min(2, count)) moves.set(i, { by, exact, sure, heard: agree.map(x => x.j) })
      }

      // Cues that moved together; a stretch without one sure cue is chance.
      let stretch: number[] = []
      const settle = () => {
        if (stretch.some(i => moves.get(i)!.sure)) {
          for (const i of stretch) {
            const m = moves.get(i)!
            shift[i] = m.exact
            for (const j of m.heard) claimed[j] = 1
            matched += m.heard.length
          }
          found = true
        }
        stretch = []
      }
      for (let i = from; i <= to; i++) {
        const m = moves.get(i)
        const last = stretch.length ? moves.get(stretch[stretch.length - 1])! : null
        if (!m || (last && Math.abs(m.by - last.by) > TOLERANCE)) settle()
        if (m) stretch.push(i)
      }
      settle()
    }
    if (!found) break
  }

  // A cue nothing placed, between two that moved together, moved with them:
  // a line of music, one the recogniser did not catch. Any other is missing.
  const missing: number[] = []
  const placed = shift.map(s => s !== null)
  for (let i = 0; i < cues.length; i++) {
    if (placed[i]) continue
    let p = i - 1
    while (p >= 0 && !placed[p]) p--
    let q = i + 1
    while (q < cues.length && !placed[q]) q++
    const before = p >= 0 ? shift[p]! : null
    const after = q < cues.length ? shift[q]! : null
    if (before !== null && after !== null && Math.abs(before - after) <= TOLERANCE) {
      shift[i] = before
    } else {
      // Kept beside the cue before it — where it was, as far as anyone can say.
      shift[i] = before ?? after ?? 0
      missing.push(cues[i].index)
    }
  }

  const duration = opts.duration ?? Number.POSITIVE_INFINITY
  const at = cues.map((c, i) => ({ i, start: srtToSec(c.start) + shift[i]!, end: srtToSec(c.end) + shift[i]! }))
  for (const t of at) {
    if (t.end <= 0 || t.start >= duration) {
      if (!missing.includes(cues[t.i].index)) missing.push(cues[t.i].index)
    }
    const length = t.end - t.start
    t.start = Math.min(Math.max(0, t.start), Math.max(0, duration - length))
    t.end = t.start + length
  }

  // Where a cut now falls inside a hand-held line, the line gives way to the
  // next one rather than overlapping it.
  const lost = new Set(missing)
  const kept = at.filter(t => !lost.has(cues[t.i].index)).sort((a, b) => a.start - b.start)
  for (let k = 0; k + 1 < kept.length; k++) {
    if (kept[k].end > kept[k + 1].start && kept[k + 1].start - kept[k].start >= 1 / fps) kept[k].end = kept[k + 1].start
  }

  // Lines the new cut does not say stay beside the line before them, in their
  // order, but only in the room left before the next line that is heard: laid
  // over it, they would put a clash on a line that is right. Too little room,
  // and they share what there is.
  for (let i = 0; i < at.length; ) {
    if (!lost.has(cues[i].index)) { i++; continue }
    let j = i
    while (j < at.length && lost.has(cues[j].index)) j++
    const run = at.slice(i, j)
    const lo = i > 0 ? at[i - 1].end : 0
    const hi = Math.min(kept.find(t => t.start >= lo - 1e-6)?.start ?? duration, duration)
    if (Number.isFinite(hi) && run.some(t => t.start < lo - 1e-6 || t.end > hi + 1e-6)) {
      const slot = Math.max(hi - lo, run.length / fps) / run.length
      run.forEach((t, k) => {
        const length = t.end - t.start
        t.start = lo + k * slot
        t.end = t.start + Math.min(length, slot)
      })
    }
    i = j
  }

  return {
    times: new Map(at.map(t => [cues[t.i].index, { start: secToSrt(t.start, fps), end: secToSrt(t.end, fps) }])),
    missing: missing.sort((a, b) => a - b),
    matched,
    total: words.length,
  }
}
