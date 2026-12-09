import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { db, query } from '../../lib/db/client.ts'
import { createProject } from '../../lib/db/projects.ts'
import { createLink, registerGuest } from '../../lib/db/review-links.ts'
import {
  ConflictError,
  createSequence,
  getSequence,
  getVersion,
  listVersions,
  updateSequence,
} from '../../lib/db/sequences.ts'
import {
  applyFeedback,
  countSuggestions,
  discardSuggestion,
  listProposals,
  listSuggestions,
  proposeEdits,
} from '../../lib/db/suggestions.ts'
import { UnknownCueError, readCues } from '../../lib/subtitles/data.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * A client's corrections as proposals, and «Aplicar feedback», against a real
 * Postgres: the sequence stays the team's until they apply, applying numbers the
 * result (v01 before, v02 after), proposals follow their cue when cues are
 * split or deleted, and none of it crosses organisations.
 *
 *   npm run test:db
 */

const HAS_DB = Boolean(process.env.DATABASE_URL)
const orgA = `test_org_${randomBytes(6).toString('hex')}`
const orgB = `test_org_${randomBytes(6).toString('hex')}`
const user = 'user_feedback'

before(async () => {
  if (!HAS_DB) return
  await requireDisposableDatabase()
  for (const org of [orgA, orgB]) {
    await query(
      'insert into "organization" ("id", "name", "slug", "createdAt") values ($1, $2, $3, now())',
      [org, `Productora ${org.slice(-4)}`, org],
    )
  }
})

after(async () => {
  if (!HAS_DB) return
  await query('delete from "organization" where id = any($1)', [[orgA, orgB]])
  await db().end()
})

const cue = (index: number, text: string) =>
  ({ index, start: `00:00:0${index},000`, end: `00:00:0${index},500`, text })

async function reviewed(org: string) {
  const project = await createProject(org, { name: 'Spot' })
  const sequence = await createSequence(org, {
    projectId: project.id,
    name: 'Bobina',
    data: {
      subtitles: [cue(1, 'one'), cue(2, 'two'), cue(3, 'three')],
      translations: { Spanish: [cue(1, 'uno'), cue(2, 'dos'), cue(3, 'tres')] },
    },
  })
  const link = await createLink(org, { projectId: project.id, sequenceId: sequence.id })
  const { guest: ana } = await registerGuest(org, link.id, { name: 'Ana', email: `ana-${randomBytes(3).toString('hex')}@example.com` })
  const { guest: leo } = await registerGuest(org, link.id, { name: 'Leo', email: `leo-${randomBytes(3).toString('hex')}@example.com` })
  return { sequence, ana, leo }
}

const spanish = async (org: string, id: string) =>
  readCues((await getSequence(org, id))?.data).translations.Spanish.map(c => c.text)

describe('client feedback against a live database', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('keeps a client’s correction as a proposal and leaves the sequence alone', async () => {
    const { sequence, ana } = await reviewed(orgA)

    const list = await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 2, text: 'DOS' }])
    assert.equal(list?.length, 1)
    assert.equal(list?.[0].base_text, 'dos', 'what the line said when it was proposed')
    assert.equal(list?.[0].author_name, 'Ana')
    assert.deepEqual(await spanish(orgA, sequence.id), ['uno', 'dos', 'tres'])
    assert.equal((await getSequence(orgA, sequence.id))?.version, sequence.version, 'no save, no new version')

    // Proposed again: replaced. Put back the way it was: withdrawn.
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 2, text: 'Dos.' }])
    assert.deepEqual((await listSuggestions(orgA, sequence.id)).map(p => p.text), ['Dos.'])
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 2, text: 'dos' }])
    assert.equal(await countSuggestions(orgA, sequence.id), 0)

    // A cue that is not there: refused, and nothing of the batch written.
    await assert.rejects(
      proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 1, text: 'UNO' }, { lang: 'Spanish', index: 99, text: 'x' }]),
      UnknownCueError,
    )
    assert.equal(await countSuggestions(orgA, sequence.id), 0)
  })

  it('applies every proposal in one numbered save: v01 before, v02 after, v03 the next round', async () => {
    const { sequence, ana, leo } = await reviewed(orgA)
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 1, text: 'UNO' }, { lang: 'source', index: 3, text: 'THREE' }])
    await proposeEdits(orgA, sequence.id, leo.id, [{ lang: 'Spanish', index: 2, text: 'DOS' }])

    const first = await applyFeedback(orgA, sequence.id, user)
    assert.equal(first?.applied, 3)
    assert.equal(first?.milestone, 2)
    assert.deepEqual(await spanish(orgA, sequence.id), ['UNO', 'DOS', 'tres'])
    assert.equal(readCues(first?.sequence.data).subtitles[2].text, 'THREE')
    assert.equal(await countSuggestions(orgA, sequence.id), 0, 'applied proposals are no longer pending')
    assert.deepEqual(await listSuggestions(orgA, sequence.id), [])

    // Kept as the record of what the client changed, and out of reach of «Descartar».
    const kept = await listProposals(orgA, sequence.id)
    assert.deepEqual(kept.map(p => [p.lang, p.cue_index, p.text]), [['Spanish', 1, 'UNO'], ['Spanish', 2, 'DOS'], ['source', 3, 'THREE']])
    assert.ok(kept.every(p => p.applied_at !== null))
    assert.equal(await discardSuggestion(orgA, sequence.id, kept[0].id), false)

    // Proposing again on an applied line opens a new proposal beside the old one.
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 1, text: 'Uno.' }])
    assert.deepEqual((await listSuggestions(orgA, sequence.id)).map(p => p.text), ['Uno.'])
    assert.equal((await listProposals(orgA, sequence.id)).filter(p => p.cue_index === 1).length, 2)
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 1, text: 'UNO' }])

    const numbered = (await listVersions(orgA, sequence.id)).filter(v => v.milestone !== null)
    assert.deepEqual(numbered.map(v => v.milestone), [2, 1])
    assert.equal(numbered[1].note, 'Antes del feedback')
    assert.match(numbered[0].note ?? '', /^Feedback aplicado · 3 cambios de (Ana, Leo|Leo, Ana)$/)
    const v01 = await getVersion(orgA, sequence.id, numbered[1].id)
    assert.deepEqual(readCues(v01?.data).translations.Spanish.map(c => c.text), ['uno', 'dos', 'tres'], 'v01 is the way back')

    // A save by the same person straight after is a version of its own, not more of v02.
    await updateSequence(orgA, sequence.id, { data: { ...(first?.sequence.data as object), note: 'x' } }, { createdBy: user })
    // Listed numbered first, then the autosaves.
    const after = await listVersions(orgA, sequence.id)
    assert.deepEqual(after.slice(0, 2).map(v => v.milestone), [2, 1])
    const saved = after.find(v => v.milestone === null)
    assert.ok((saved?.version ?? 0) > (after[0].version ?? 0), 'the save is an autosave of its own, after v02')
    // A client is sent the rounds only.
    assert.deepEqual((await listVersions(orgA, sequence.id, { numberedOnly: true })).map(v => v.milestone), [2, 1])

    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 3, text: 'TRES' }])
    const second = await applyFeedback(orgA, sequence.id, user)
    assert.equal(second?.milestone, 3, 'no second v01')
    assert.deepEqual(
      (await listVersions(orgA, sequence.id)).filter(v => v.milestone !== null).map(v => v.milestone),
      [3, 2, 1],
    )

    const nothing = await applyFeedback(orgA, sequence.id, user)
    assert.equal(nothing?.applied, 0)
    assert.equal((await listVersions(orgA, sequence.id)).filter(v => v.milestone !== null).length, 3)
  })

  it('keeps proposals accepted one by one in the same numbered version', async () => {
    const { sequence, ana, leo } = await reviewed(orgA)
    const mine = await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 1, text: 'UNO' }, { lang: 'Spanish', index: 2, text: 'DOS' }])
    const his = await proposeEdits(orgA, sequence.id, leo.id, [{ lang: 'source', index: 3, text: 'THREE' }])
    const [uno, dos] = mine!.filter(p => p.guest_id === ana.id).sort((a, b) => a.cue_index - b.cue_index)
    const three = his!.find(p => p.guest_id === leo.id)!

    const one = await applyFeedback(orgA, sequence.id, user, [uno.id])
    assert.deepEqual(one?.edits, [{ lang: 'Spanish', index: 1, text: 'UNO' }])
    assert.deepEqual(one?.ids, [uno.id])
    const two = await applyFeedback(orgA, sequence.id, user, [dos.id, three.id])
    assert.equal(two?.milestone, 2, 'the same round, not a v03')
    assert.deepEqual(await spanish(orgA, sequence.id), ['UNO', 'DOS', 'tres'])

    const numbered = (await listVersions(orgA, sequence.id)).filter(v => v.milestone !== null)
    assert.deepEqual(numbered.map(v => v.milestone), [2, 1])
    assert.match(numbered[0].note ?? '', /^Feedback aplicado · 3 cambios de (Ana, Leo|Leo, Ana)$/)
    const v02 = await getVersion(orgA, sequence.id, numbered[0].id)
    assert.equal(readCues(v02?.data).subtitles[2].text, 'THREE', 'v02 holds the whole round')

    // Somebody else accepting is a round of their own.
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 3, text: 'TRES' }])
    assert.equal((await applyFeedback(orgA, sequence.id, 'user_other'))?.milestone, 3)
  })

  it('moves proposals with their cue, and drops one whose cue is deleted', async () => {
    const { sequence, ana } = await reviewed(orgA)
    await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 2, text: 'DOS' }, { lang: 'Spanish', index: 3, text: 'TRES' }])

    // Cue 1 split in two: everything from 2 down moves by one.
    const split = {
      subtitles: [cue(1, 'o'), cue(2, 'ne'), cue(3, 'two'), cue(4, 'three')],
      translations: { Spanish: [cue(1, 'u'), cue(2, 'no'), cue(3, 'dos'), cue(4, 'tres')] },
    }
    await updateSequence(orgA, sequence.id, { data: split }, { createdBy: user, anchorOps: [{ fromIndex: 2, delta: 1 }] })
    assert.deepEqual((await listSuggestions(orgA, sequence.id)).map(p => [p.cue_index, p.text]), [[3, 'DOS'], [4, 'TRES']])

    // Cue 4 deleted: its proposal has nothing left to change.
    const cut = { subtitles: split.subtitles.slice(0, 3), translations: { Spanish: split.translations.Spanish.slice(0, 3) } }
    await updateSequence(orgA, sequence.id, { data: cut }, { createdBy: user, anchorOps: [{ dropIndex: 4, fromIndex: 5, delta: -1 }] })
    assert.deepEqual((await listSuggestions(orgA, sequence.id)).map(p => p.cue_index), [3])

    await applyFeedback(orgA, sequence.id, user)
    assert.deepEqual(await spanish(orgA, sequence.id), ['u', 'no', 'DOS'])
  })

  it('refuses a proposal made on a page older than the team’s last save', async () => {
    const { sequence, ana } = await reviewed(orgA)
    // The team splits a cue and saves: every number below moves.
    await updateSequence(orgA, sequence.id, { name: 'Bobina 2' }, { createdBy: user })
    await updateSequence(orgA, sequence.id, { data: (await getSequence(orgA, sequence.id))?.data as object }, { createdBy: user })
    const now = (await getSequence(orgA, sequence.id))!.version
    assert.notEqual(now, sequence.version)

    await assert.rejects(
      proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 2, text: 'DOS' }], sequence.version),
      ConflictError,
    )
    assert.equal(await countSuggestions(orgA, sequence.id), 0)
    assert.equal((await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 2, text: 'DOS' }], now))?.length, 1)
  })

  it('applies only the proposals the team had on screen', async () => {
    const { sequence, ana, leo } = await reviewed(orgA)
    const [seen] = (await proposeEdits(orgA, sequence.id, ana.id, [{ lang: 'Spanish', index: 1, text: 'UNO' }])) ?? []
    // Arrives after the panel was drawn.
    await proposeEdits(orgA, sequence.id, leo.id, [{ lang: 'Spanish', index: 2, text: 'DOS' }])

    const applied = await applyFeedback(orgA, sequence.id, user, [seen.id])
    assert.equal(applied?.applied, 1)
    assert.deepEqual(await spanish(orgA, sequence.id), ['UNO', 'dos', 'tres'])
    assert.deepEqual((await listSuggestions(orgA, sequence.id)).map(p => p.text), ['DOS'])
  })

  it('answers a malformed sequence id with nothing rather than an error', async () => {
    assert.equal(await countSuggestions(orgA, 'abc'), 0)
    assert.deepEqual(await listSuggestions(orgA, 'abc'), [])
    assert.equal(await applyFeedback(orgA, 'abc', user), null)
    assert.equal(await proposeEdits(orgA, 'abc', 'abc', [{ lang: 'Spanish', index: 1, text: 'x' }]), null)
  })

  it('keeps every organisation’s feedback to itself', async () => {
    const a = await reviewed(orgA)
    const b = await reviewed(orgB)
    const [mine] = (await proposeEdits(orgA, a.sequence.id, a.ana.id, [{ lang: 'Spanish', index: 1, text: 'UNO' }])) ?? []

    assert.equal((await listSuggestions(orgB, a.sequence.id)).length, 0)
    assert.equal((await listProposals(orgB, a.sequence.id)).length, 0)
    assert.equal(await countSuggestions(orgB, a.sequence.id), 0)
    assert.equal(await discardSuggestion(orgB, a.sequence.id, mine.id), false)
    assert.equal(await applyFeedback(orgB, a.sequence.id, user), null)
    assert.equal(await proposeEdits(orgB, a.sequence.id, b.ana.id, [{ lang: 'Spanish', index: 1, text: 'x' }]), null)
    assert.deepEqual(await spanish(orgA, a.sequence.id), ['uno', 'dos', 'tres'])

    assert.equal(await discardSuggestion(orgA, a.sequence.id, mine.id), true)
    assert.equal(await countSuggestions(orgA, a.sequence.id), 0)
  })
})
