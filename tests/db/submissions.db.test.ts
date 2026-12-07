import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { db, query } from '../../lib/db/client.ts'
import { createComment } from '../../lib/db/comments.ts'
import { createProject } from '../../lib/db/projects.ts'
import { createLink, registerGuest } from '../../lib/db/review-links.ts'
import { createSequence } from '../../lib/db/sequences.ts'
import { reviewState, submitReview } from '../../lib/db/submissions.ts'
import { proposeEdits } from '../../lib/db/suggestions.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * «Enviar revisión» against a real Postgres: it records what the client left,
 * a second press with nothing new records nothing (so the team is told once),
 * anything changed since — a proposal, a withdrawal, a note — makes it new,
 * and none of it is seen from another organisation.
 *
 *   npm run test:db
 */

const HAS_DB = Boolean(process.env.DATABASE_URL)
const orgA = `test_org_${randomBytes(6).toString('hex')}`
const orgB = `test_org_${randomBytes(6).toString('hex')}`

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

async function reviewing(org: string) {
  const project = await createProject(org, { name: 'Spot' })
  const sequence = await createSequence(org, {
    projectId: project.id,
    name: 'Bobina',
    data: { subtitles: [cue(1, 'one'), cue(2, 'two')], translations: { Spanish: [cue(1, 'uno'), cue(2, 'dos')] } },
  })
  const link = await createLink(org, { projectId: project.id, sequenceId: sequence.id })
  const { guest } = await registerGuest(org, link.id, { name: 'Ana', email: `ana-${randomBytes(3).toString('hex')}@example.com` })
  return { sequenceId: sequence.id, linkId: link.id, guestId: guest.id }
}

describe('a client sending their review', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('records what was left, and a second press with nothing new is not news', async () => {
    const ids = await reviewing(orgA)
    assert.deepEqual(await reviewState(orgA, ids.sequenceId, ids.guestId), { last: null, changed: true, proposals: 0, comments: 0 })

    await proposeEdits(orgA, ids.sequenceId, ids.guestId, [{ lang: 'Spanish', index: 2, text: 'DOS' }])
    await createComment(orgA, { sequenceId: ids.sequenceId, cueIndex: 1, body: 'Más corto', guestId: ids.guestId })

    const first = await submitReview(orgA, ids)
    assert.equal(first.repeat, false)
    assert.equal(first.proposals, 1)
    assert.equal(first.comments, 1)

    const again = await submitReview(orgA, ids)
    assert.equal(again.repeat, true, 'nothing new: no second row, no second mail')
    assert.equal(again.at, first.at)
    const state = await reviewState(orgA, ids.sequenceId, ids.guestId)
    assert.equal(state.changed, false)
    assert.equal(state.comments, 0, 'notes are counted from the last time it was sent')
  })

  it('is news again after a new note, a changed proposal or a withdrawn one', async () => {
    const ids = await reviewing(orgA)
    await proposeEdits(orgA, ids.sequenceId, ids.guestId, [{ lang: 'Spanish', index: 2, text: 'DOS' }])
    await submitReview(orgA, ids)

    await createComment(orgA, { sequenceId: ids.sequenceId, cueIndex: 2, body: 'Y esta', guestId: ids.guestId })
    assert.equal((await reviewState(orgA, ids.sequenceId, ids.guestId)).changed, true, 'a note')
    assert.equal((await submitReview(orgA, ids)).repeat, false)

    await proposeEdits(orgA, ids.sequenceId, ids.guestId, [{ lang: 'Spanish', index: 2, text: 'Dos.' }])
    assert.equal((await reviewState(orgA, ids.sequenceId, ids.guestId)).changed, true, 'a proposal rewritten')
    assert.equal((await submitReview(orgA, ids)).repeat, false)

    await proposeEdits(orgA, ids.sequenceId, ids.guestId, [{ lang: 'Spanish', index: 2, text: 'dos' }])
    const withdrawn = await reviewState(orgA, ids.sequenceId, ids.guestId)
    assert.equal(withdrawn.changed, true, 'a proposal withdrawn')
    assert.equal(withdrawn.proposals, 0)
  })

  it('lets a client send a review with nothing to change', async () => {
    const ids = await reviewing(orgA)
    const sent = await submitReview(orgA, ids)
    assert.equal(sent.repeat, false)
    assert.equal(sent.proposals + sent.comments, 0)
  })

  it('is not seen from another organisation', async () => {
    const ids = await reviewing(orgA)
    await submitReview(orgA, ids)
    assert.deepEqual(await reviewState(orgB, ids.sequenceId, ids.guestId), { last: null, changed: true, proposals: 0, comments: 0 })
  })
})
