import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { listCueAuthors } from '../../lib/db/authors.ts'
import { db, query } from '../../lib/db/client.ts'
import { createProject } from '../../lib/db/projects.ts'
import { createLink, registerGuest } from '../../lib/db/review-links.ts'
import { createSequence, saveTextEdits, updateSequence } from '../../lib/db/sequences.ts'
import { applyFeedback, proposeEdits } from '../../lib/db/suggestions.ts'
import { splitAnchors } from '../../types/comment.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * Who wrote each line, against a real Postgres (migration 0027): written by
 * the save that changes it, moved with its cue, the client's when the client
 * wrote it, and read back from the history for a sequence from before.
 *
 *   npm run test:db
 */

const HAS_DB = Boolean(process.env.DATABASE_URL)
const suffix = randomBytes(6).toString('hex')
const org = `test_org_${suffix}`
const other = `test_org_o_${suffix}`
const ana = { id: `test_user_ana_${suffix}`, name: 'Ana' }
const bea = { id: `test_user_bea_${suffix}`, name: 'Bea' }

before(async () => {
  if (!HAS_DB) return
  await requireDisposableDatabase()
  for (const id of [org, other]) {
    await query('insert into "organization" ("id", "name", "slug", "createdAt") values ($1, $2, $3, now())', [id, id, id])
  }
  for (const u of [ana, bea]) {
    await query('insert into "user" ("id", "name", "email", "emailVerified") values ($1, $2, $3, true)', [u.id, u.name, `${u.id}@example.test`])
  }
})

after(async () => {
  if (!HAS_DB) return
  await query('delete from "organization" where id = any($1)', [[org, other]])
  await query('delete from "user" where id = any($1)', [[ana.id, bea.id]])
  await db().end()
})

const cue = (index: number, text: string, machine?: string) => ({
  index, start: `00:00:0${index},000`, end: `00:00:0${index},500`, text, ...(machine ? { machine } : {}),
})
/** What the machine wrote, kept on every cue however the text changes. */
const MACHINE = { source: ['one', 'two', 'three'], spanish: ['uno', 'dos', 'tres'] }
const data = (source: string[], spanish: string[]) => ({
  subtitles: source.map((t, i) => cue(i + 1, t, MACHINE.source[i])),
  translations: { Spanish: spanish.map((t, i) => cue(i + 1, t, MACHINE.spanish[i])) },
})
/** The marks as `lang:cue:name`, for comparing at a glance. */
const marks = async (o: string, id: string) =>
  (await listCueAuthors(o, id)).map(a => `${a.lang}:${a.cue_index}:${a.name}${a.guest ? ' (cliente)' : ''}`).sort()

async function machineMade() {
  const project = await createProject(org, { name: 'Documental' })
  return createSequence(org, {
    projectId: project.id, name: 'Bobina', createdBy: ana.id,
    data: data(['one', 'two', 'three'], ['uno', 'dos', 'tres']),
  })
}

describe('who wrote each line, against a live database', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('marks nobody for what the machine wrote, and whoever changes a line after', async () => {
    const s = await machineMade()
    assert.deepEqual(await marks(org, s.id), [])

    const edited = data(['one', 'two', 'three'], ['uno', 'dos, mejor', 'tres'])
    const v2 = await updateSequence(org, s.id, { data: edited }, { createdBy: bea.id })
    // Retimed by Ana: not writing.
    const retimed = { ...edited, subtitles: edited.subtitles.map(c => (c.index === 1 ? { ...c, end: '00:00:01,900' } : c)) }
    await updateSequence(org, s.id, { data: retimed }, { createdBy: ana.id, expectedVersion: v2!.version })
    assert.deepEqual(await marks(org, s.id), ['Spanish:2:Bea'])
  })

  it('moves a mark with its cue when one above is split', async () => {
    const s = await machineMade()
    await updateSequence(org, s.id, { data: data(['one', 'two', 'three, edited'], ['uno', 'dos', 'tres']) }, { createdBy: bea.id })
    const split = {
      subtitles: [cue(1, 'o'), cue(2, 'ne'), cue(3, 'two', 'two'), cue(4, 'three, edited', 'three')],
      translations: { Spanish: [cue(1, 'u'), cue(2, 'no'), cue(3, 'dos', 'dos'), cue(4, 'tres', 'tres')] },
    }
    await updateSequence(org, s.id, { data: split }, { createdBy: ana.id, anchorOps: [splitAnchors(1).op] })
    assert.deepEqual(await marks(org, s.id), ['Spanish:1:Ana', 'Spanish:2:Ana', 'source:1:Ana', 'source:2:Ana', 'source:4:Bea'])
  })

  it('credits the client for what they wrote and what the team applied from them', async () => {
    const s = await machineMade()
    const link = await createLink(org, { projectId: s.project_id, sequenceId: s.id })
    const { guest } = await registerGuest(org, link.id, { name: 'Carla', email: `carla-${suffix}@example.com` })

    await saveTextEdits(org, s.id, [{ lang: 'source', index: 1, text: 'ONE' }], { guestId: guest.id })
    await proposeEdits(org, s.id, guest.id, [{ lang: 'Spanish', index: 3, text: 'TRES' }])
    await applyFeedback(org, s.id, ana.id)
    assert.deepEqual(await marks(org, s.id), ['Spanish:3:Carla (cliente)', 'source:1:Carla (cliente)'])
  })

  it('reads the marks of an older sequence back from its history, once', async () => {
    const s = await machineMade()
    await updateSequence(org, s.id, { data: data(['one', 'two!', 'three'], ['uno', 'dos', 'tres']) }, { createdBy: bea.id })
    await updateSequence(org, s.id, { data: data(['one', 'two!', 'three'], ['uno', 'dos', 'tres!']) }, { createdBy: ana.id })
    const live = await marks(org, s.id)
    assert.deepEqual(live, ['Spanish:3:Ana', 'source:2:Bea'])

    // As if written before marks were kept.
    await query('delete from cue_authors where org_id = $1 and sequence_id = $2', [org, s.id])
    await query('update sequences set authors_rebuilt = false where org_id = $1 and id = $2', [org, s.id])
    assert.deepEqual(await marks(org, s.id), live)
    const [{ authors_rebuilt }] = await query<{ authors_rebuilt: boolean }>('select authors_rebuilt from sequences where id = $1', [s.id])
    assert.equal(authors_rebuilt, true)
  })

  it('shows another organisation nothing', async () => {
    const s = await machineMade()
    await updateSequence(org, s.id, { data: data(['one!', 'two', 'three'], ['uno', 'dos', 'tres']) }, { createdBy: bea.id })
    assert.deepEqual(await listCueAuthors(other, s.id), [])
  })
})
