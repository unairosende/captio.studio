import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deleteAnchors, reorderAnchors, splitAnchors } from '../../types/comment.ts'
import { asMachineWrote, diffMarks, followCues, replayAuthors, stampAuthors, type Mark } from '../../lib/subtitles/authors.ts'
import type { SequenceCues } from '../../lib/subtitles/data.ts'
import type { Subtitle } from '../../lib/subtitles/types.ts'

const cue = (index: number, text: string, machine?: string): Subtitle => ({
  index,
  start: `00:00:${String(index).padStart(2, '0')},000`,
  end: `00:00:${String(index).padStart(2, '0')},900`,
  text,
  ...(machine !== undefined ? { machine } : {}),
})
const track = (source: Subtitle[], translations: Record<string, Subtitle[]> = {}): SequenceCues => ({ subtitles: source, translations })
const mark = (lang: string, cue_index: number, author_id: string, at = 't0'): Mark => ({ cue_index, lang, author_id, guest_id: null, at })
const who = (marks: Mark[]) => marks.map(m => `${m.lang}:${m.cue_index}:${m.author_id ?? `g/${m.guest_id}`}`).sort()

describe('following cues through a save', () => {
  const four = [1, 2, 3, 4].map(i => cue(i, `l${i}`))

  it('replays the editor’s splits and deletes, as the comments move', () => {
    // Split 2: 3 → 4, 4 → 5. Then delete 4 (old 3): it goes, 5 → 4.
    const moved = followCues(four, [], [splitAnchors(2).op, deleteAnchors(4).op])
    assert.deepEqual([...moved], [[1, 1], [2, 2], [4, 4]])
  })

  it('keeps the numbers when nothing says otherwise and the count is the same', () => {
    assert.deepEqual([...followCues(four, four, [])], [[1, 1], [2, 2], [3, 3], [4, 4]])
  })

  it('follows by start time when the count changed without saying how', () => {
    const after = [four[0], four[2], four[3]].map((c, i) => ({ ...c, index: i + 1 }))
    assert.deepEqual([...followCues(four, after, [])], [[1, 1], [3, 2], [4, 3]])
  })
})

describe('who wrote each line', () => {
  it('credits the writer with the lines whose text changed, and only those', () => {
    const before = track([cue(1, 'Hola'), cue(2, 'Adiós')], { English: [cue(1, 'Hi'), cue(2, 'Bye')] })
    const after = track([cue(1, 'Hola'), cue(2, 'Adiós, amigo')], { English: [cue(1, 'Hello'), cue(2, 'Bye')] })
    const marks = stampAuthors([mark('source', 1, 'ana')], before, after, [], { userId: 'bea' }, 't1')
    assert.deepEqual(who(marks), ['English:1:bea', 'source:1:ana', 'source:2:bea'])
  })

  it('does not count retiming as writing', () => {
    const before = track([cue(1, 'Hola')])
    const after = track([{ ...cue(1, 'Hola'), end: '00:00:01,500' }])
    assert.deepEqual(stampAuthors([mark('source', 1, 'ana')], before, after, [], { userId: 'bea' }, 't1'), [mark('source', 1, 'ana')])
  })

  it('leaves what the machine wrote unmarked, and drops the mark when it comes back', () => {
    const before = track([cue(1, 'Hola, buenas', 'Hola buenas')])
    const back = track([cue(1, 'Hola buenas', 'Hola buenas')])
    assert.deepEqual(stampAuthors([mark('source', 1, 'ana')], before, back, [], { userId: 'bea' }, 't1'), [])
    const translated = track([cue(1, 'Hola buenas')], { English: [cue(1, 'Hi there', 'Hi there')] })
    assert.deepEqual(stampAuthors([], back, translated, [], { userId: 'bea' }, 't1'), [])
  })

  it('moves a mark with its cue through a split, and gives both halves to whoever split', () => {
    const before = track([cue(1, 'Uno'), cue(2, 'Dos tres'), cue(3, 'Cuatro')])
    const after = track([cue(1, 'Uno'), cue(2, 'Dos'), cue(3, 'tres'), cue(4, 'Cuatro')])
    const marks = stampAuthors([mark('source', 3, 'ana')], before, after, [splitAnchors(2).op], { userId: 'bea' }, 't1')
    assert.deepEqual(who(marks), ['source:2:bea', 'source:3:bea', 'source:4:ana'])
  })

  it('credits nobody for an import or a restore, and forgets the lines it replaced', () => {
    const before = track([cue(1, 'Hola'), cue(2, 'Adiós')])
    const imported = track([cue(1, 'Hola'), cue(2, 'Hasta luego')])
    const marks = stampAuthors([mark('source', 1, 'ana'), mark('source', 2, 'ana')], before, imported, [], null, 't1')
    assert.deepEqual(who(marks), ['source:1:ana'])
  })

  it('credits the client by their guest id', () => {
    const marks = stampAuthors([], track([cue(1, 'Hola')]), track([cue(1, 'Hola!')]), [], { guestId: 'g1' }, 't1')
    assert.deepEqual(marks, [{ cue_index: 1, lang: 'source', author_id: null, guest_id: 'g1', at: 't1' }])
  })

  it('drops the marks of a language that is gone', () => {
    const before = track([cue(1, 'Hola')], { English: [cue(1, 'Hi')] })
    const marks = stampAuthors([mark('English', 1, 'ana')], before, track([cue(1, 'Hola')]), [], { userId: 'bea' }, 't1')
    assert.deepEqual(marks, [])
  })
})

describe('marks read back from the history', () => {
  it('credits each version’s saver, starting from what the machine wrote', async () => {
    const v1 = track([cue(1, 'Hola, Ana', 'Hola ana'), cue(2, 'Importada')])
    const v2 = track([cue(1, 'Hola, Ana', 'Hola ana'), cue(2, 'Importada y corregida')])
    const marks = await replayAuthors(null, [
      { cues: v1, created_by: 'ana', guest_id: null, created_at: 't1' },
      { cues: v2, created_by: 'bea', guest_id: null, created_at: 't2' },
    ], [], v2)
    assert.deepEqual(who(marks), ['source:1:ana', 'source:2:bea'])
    assert.equal(asMachineWrote(v1).subtitles[1].text, 'Importada', 'no machine text: the file as it came')
  })

  it('compares the first version in the window with the last one before it', async () => {
    const old = track([cue(1, 'Hola'), cue(2, 'Adiós')])
    const v = track([cue(1, 'Hola'), cue(2, 'Adiós!')])
    const marks = await replayAuthors(old, [{ cues: v, created_by: 'bea', guest_id: null, created_at: 't1' }], [], v)
    assert.deepEqual(who(marks), ['source:2:bea'], 'older than the window: no mark')
  })

  it('gives the client the lines that still say what they proposed', async () => {
    const v = track([cue(1, 'Como dijo el cliente', 'Máquina'), cue(2, 'Cambiado después', 'Máquina')])
    const marks = await replayAuthors(null, [{ cues: v, created_by: 'ana', guest_id: null, created_at: 't1' }], [
      { cue_index: 1, lang: 'source', text: 'Como dijo el cliente', guest_id: 'g1', applied_at: 't2' },
      { cue_index: 2, lang: 'source', text: 'Lo que propuso', guest_id: 'g1', applied_at: 't2' },
    ], v)
    assert.deepEqual(who(marks), ['source:1:g/g1', 'source:2:ana'])
  })

  it('has nothing to say without versions', async () => {
    assert.deepEqual(await replayAuthors(null, [], [], track([cue(1, 'Hola')])), [])
  })
})

describe('writing the marks back', () => {
  it('rewrites only what changed', () => {
    const prev = [mark('source', 1, 'ana'), mark('source', 2, 'ana')]
    const next = [mark('source', 1, 'ana'), mark('source', 2, 'bea', 't1'), mark('source', 3, 'bea', 't1')]
    const { gone, added } = diffMarks(prev, next)
    assert.deepEqual(who(gone), ['source:2:ana'])
    assert.deepEqual(who(added), ['source:2:bea', 'source:3:bea'])
  })
})

describe('cues that changed places', () => {
  it('follows each cue to its new number, and keeps its mark', () => {
    const before = track([cue(1, 'a'), cue(2, 'b'), cue(3, 'c')])
    // 3 played first in the new cut: 3 → 1, 1 → 2, 2 → 3.
    const after = track([cue(1, 'c'), cue(2, 'a'), cue(3, 'b')])
    const ops = [reorderAnchors([[3, 1], [1, 2], [2, 3]]).op]
    assert.deepEqual([...followCues(before.subtitles, after.subtitles, ops)], [[1, 2], [2, 3], [3, 1]])
    const marks = stampAuthors([mark('source', 3, 'ana')], before, after, ops, { userId: 'bob' }, 't1')
    assert.deepEqual(who(marks), ['source:1:ana'])
  })
})
