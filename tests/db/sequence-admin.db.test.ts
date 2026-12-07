import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { db, query } from '../../lib/db/client.ts'
import { createProject, duplicateProject } from '../../lib/db/projects.ts'
import {
  createSequence,
  duplicateSequence,
  getSequence,
  getSequenceState,
  listSequences,
  setSequenceAdmin,
} from '../../lib/db/sequences.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * Who administers a sequence, against a real Postgres (migration 0026).
 *
 * Runs only when DATABASE_URL is set:
 *   npm run test:db
 */

const HAS_DB = Boolean(process.env.DATABASE_URL)
const suffix = randomBytes(6).toString('hex')
const org = `test_org_${suffix}`
const other = `test_org_o_${suffix}`
const users = {
  ana: { id: `test_user_ana_${suffix}`, name: 'Ana' },
  bea: { id: `test_user_bea_${suffix}`, name: 'Bea' },
  outsider: { id: `test_user_out_${suffix}`, name: 'Otra' },
}

before(async () => {
  if (!HAS_DB) return
  await requireDisposableDatabase()
  for (const id of [org, other]) {
    await query('insert into "organization" ("id", "name", "slug", "createdAt") values ($1, $2, $3, now())', [id, id, id])
  }
  for (const u of Object.values(users)) {
    await query('insert into "user" ("id", "name", "email", "emailVerified") values ($1, $2, $3, true)', [
      u.id,
      u.name,
      `${u.id}@example.test`,
    ])
  }
  for (const [u, o] of [[users.ana, org], [users.bea, org], [users.outsider, other]] as const) {
    await query(
      'insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values ($1, $2, $3, $4, now())',
      [`test_member_${u.id}`, o, u.id, 'member'],
    )
  }
})

after(async () => {
  if (!HAS_DB) return
  await query('delete from "organization" where id = any($1)', [[org, other]])
  await query('delete from "user" where id = any($1)', [Object.values(users).map(u => u.id)])
  await db().end()
})

describe('sequence administrators against a live database', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('makes the maker the administrator, and reads their name with the row', async () => {
    const project = await createProject(org, { name: 'Documental' })
    const s = await createSequence(org, { projectId: project.id, name: 'Bobina', createdBy: users.ana.id })
    assert.equal(s.admin_id, users.ana.id)
    assert.equal((await getSequence(org, s.id))?.admin_name, 'Ana')
    assert.equal((await listSequences(org, project.id))[0].admin_name, 'Ana')
    assert.equal((await getSequenceState(org, s.id))?.admin_name, 'Ana')
  })

  it('gives a copy to whoever made it', async () => {
    const project = await createProject(org, { name: 'Serie' })
    const s = await createSequence(org, { projectId: project.id, name: 'Ep. 1', createdBy: users.ana.id })
    assert.equal((await duplicateSequence(org, s.id, 'Ep. 1 (copia)', users.bea.id))?.admin_id, users.bea.id)

    const copy = await duplicateProject(org, project.id, 'Serie (copia)', users.bea.id)
    const [copied] = await listSequences(org, copy!.id)
    assert.equal(copied.admin_id, users.bea.id)
  })

  it('hands over only to a member of the same organisation, without bumping the version', async () => {
    const project = await createProject(org, { name: 'Anuncio' })
    const s = await createSequence(org, { projectId: project.id, name: 'Spot', createdBy: users.ana.id })

    assert.equal(await setSequenceAdmin(org, s.id, users.outsider.id), false, 'not in this organisation')
    assert.equal(await setSequenceAdmin(other, s.id, users.outsider.id), false, 'not this organisation’s sequence')
    assert.equal(await setSequenceAdmin(org, s.id, users.bea.id), true)

    const after = await getSequence(org, s.id)
    assert.equal(after?.admin_id, users.bea.id)
    assert.equal(after?.version, s.version, 'an open editor keeps saving without a conflict')
  })

  it('reads the languages and settings the check compares, without the cues', async () => {
    const project = await createProject(org, { name: 'Corto' })
    const s = await createSequence(org, {
      projectId: project.id,
      name: 'Corto',
      data: { subtitles: [], translations: { Spanish: [], French: [] }, settings: { maxLines: 1 } },
    })
    const state = await getSequenceState(org, s.id)
    assert.deepEqual(state?.langs.sort(), ['French', 'Spanish'])
    assert.deepEqual(state?.settings, { maxLines: 1 })

    const bare = await createSequence(org, { projectId: project.id, name: 'Vacía' })
    assert.deepEqual((await getSequenceState(org, bare.id))?.langs, [], 'data {} has no languages, and no error')
    assert.equal(await getSequenceState(other, s.id), null)
  })
})
