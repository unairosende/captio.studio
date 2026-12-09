import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { TimedWord } from '../../lib/subtitles/cues.ts'
import { recut } from '../../lib/subtitles/recut.ts'
import { secToSrt, srtToSec } from '../../lib/subtitles/timecode.ts'
import type { Subtitle } from '../../lib/subtitles/types.ts'

/** A line said from `at`, a word every 0.4 s, each 0.3 s long. */
const say = (line: string, at: number): TimedWord[] =>
  line.split(' ').map((text, i) => ({ text, start: at + i * 0.4, end: at + i * 0.4 + 0.3 }))

const LINES = [
  'Bienvenidos a la bodega de la familia.',
  'Aquí trabajamos la tierra desde hace siglos.',
  'Cada otoño recogemos la uva a mano.',
  'El mosto fermenta en barricas de roble.',
  'Después descansa tres años en la cueva.',
  'Al final llega a tu mesa.',
]

/** The old cut: one line every four seconds, each cue exactly as long as its words. */
const track: Subtitle[] = LINES.map((text, i) => {
  const words = say(text, i * 4)
  return { index: i + 1, start: secToSrt(words[0].start), end: secToSrt(words.at(-1)!.end), text }
})

/** A new cut that says these lines, in this order, from these times. */
const cut = (...parts: [number, number][]) => parts.flatMap(([line, at]) => say(LINES[line], at))
const moved = (r: ReturnType<typeof recut>) =>
  [...r.times].map(([n, t]) => Math.round((srtToSec(t.start) - srtToSec(track[n - 1].start)) * 100) / 100)

describe('carrying a track over to a new cut', () => {
  it('leaves the cues where they are when nothing changed', () => {
    const r = recut(track, cut([0, 0], [1, 4], [2, 8], [3, 12], [4, 16], [5, 20]))
    assert.deepEqual(moved(r), [0, 0, 0, 0, 0, 0])
    assert.deepEqual(r.missing, [])
    assert.equal(r.matched, r.total)
  })

  it('pulls what follows a trimmed shot back, and marks the line that went with it', () => {
    const r = recut(track, cut([0, 0], [1, 4], [3, 8], [4, 12], [5, 16]))
    assert.deepEqual(r.missing, [3])
    assert.deepEqual(moved(r).filter((_, i) => i !== 2), [0, 0, -4, -4, -4])
    // It waits in the room left between its neighbours, not over the next line.
    assert.ok(srtToSec(r.times.get(3)!.start) >= srtToSec(r.times.get(2)!.end))
    assert.ok(srtToSec(r.times.get(3)!.end) <= srtToSec(r.times.get(4)!.start))
  })

  it('keeps lines lost at the end in their order, clear of the last line heard', () => {
    const r = recut(track, cut([0, 0], [1, 4], [2, 8], [3, 12]), { duration: 15 })
    assert.deepEqual(r.missing, [5, 6])
    const s = (n: number) => srtToSec(r.times.get(n)!.start)
    const e = (n: number) => srtToSec(r.times.get(n)!.end)
    assert.ok(e(4) <= s(5) && s(5) < e(5) && e(5) <= s(6) && s(6) < e(6) && e(6) <= 15)
  })

  it('pushes what follows an added shot on', () => {
    const r = recut(track, [...cut([0, 0], [1, 4]), ...say('música y viento entre las viñas', 8), ...cut([2, 12], [3, 16], [4, 20], [5, 24])])
    assert.deepEqual(moved(r), [0, 0, 4, 4, 4, 4])
    assert.deepEqual(r.missing, [])
  })

  it('finds a scene that moved, either way', () => {
    // 1 2 | 5 6 | 3 4: the scene of lines 3 and 4 now plays after 5 and 6.
    const r = recut(track, cut([0, 0], [1, 4], [4, 8], [5, 12], [2, 16], [3, 20]))
    assert.deepEqual(moved(r), [0, 0, 8, 8, -8, -8])
    assert.deepEqual(r.missing, [])
  })

  it('moves a line nobody recognised along with the lines around it', () => {
    const r = recut(track, [...cut([0, 2], [1, 6], [2, 10]), ...say('zzz yyy xxx www vvv uuu', 14), ...cut([4, 18], [5, 22])])
    assert.deepEqual(moved(r), [2, 2, 2, 2, 2, 2])
    assert.deepEqual(r.missing, [])
  })

  it('places nothing against speech in another language', () => {
    const english = [
      'Welcome to the family winery.', 'Here we have worked the land for centuries.', 'Every autumn we pick the grapes by hand.',
      'The must ferments in oak barrels.', 'Then it rests three years in the cellar.', 'In the end it reaches your table.',
    ].flatMap((line, i) => say(line, i * 4))
    const r = recut(track, english)
    assert.ok(r.matched < r.total * 0.3)
    assert.equal(r.missing.length, 6)
  })

  it('lets a hand-held line give way where a cut now falls inside it', () => {
    const long = track.map(c => (c.index === 2 ? { ...c, end: '00:00:08,200' } : c))
    const r = recut(long, cut([0, 0], [1, 4], [3, 7]))
    assert.equal(r.times.get(2)!.end, r.times.get(4)!.start)
  })
})
