import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { db, query } from '../../lib/db/client.ts'
import { createProject } from '../../lib/db/projects.ts'
import { createSequence, findPortalSequences } from '../../lib/db/sequences.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * «Subtitular en captio» on a video already in captio opens its sequence: found
 * by the Frame.io file it was opened from, newest first, and never from another
 * organisation.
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

async function opened(org: string, name: string, file?: string) {
  const project = await createProject(org, { name: 'Spot' })
  const settings = { outputMode: 'horizontal', maxLines: 2, maxChars: null, sdh: false,
    ...(file ? { portal: { project: randomUUID(), file, name: 'spot.mp4' } } : {}) }
  return createSequence(org, { projectId: project.id, name, data: { subtitles: [], settings } })
}

describe('the sequences opened from a portal video', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('finds them by Frame.io file, newest first, and nothing else', async () => {
    const file = randomUUID()
    const first = await opened(orgA, 'Primera', file)
    const second = await opened(orgA, 'Segunda', file)
    await opened(orgA, 'Otro vídeo', randomUUID())
    await opened(orgA, 'Sin portal')
    await query('update sequences set updated_at = now() + interval \'1 minute\' where id = $1', [first.id])

    const found = await findPortalSequences(orgA, file.toUpperCase())
    assert.deepEqual(found.map(s => s.id), [first.id, second.id])
    assert.equal('data' in found[0], false, 'a summary, without the cues')
  })

  it('is not seen from another organisation, and a malformed id finds nothing', async () => {
    const file = randomUUID()
    await opened(orgA, 'De A', file)
    assert.deepEqual(await findPortalSequences(orgB, file), [])
    assert.deepEqual(await findPortalSequences(orgA, "x' or '1'='1"), [])
  })
})
