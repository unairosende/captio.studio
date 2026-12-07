import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import {
  billMedia,
  billSequence,
  currentMonthMediaSeconds,
  holdMedia,
  releaseHold,
  trialMediaSeconds,
} from '../../lib/db/billing.ts'
import { db, query, queryOne } from '../../lib/db/client.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * The month window and the charge-once rule, against a real Postgres.
 *
 * plan-limit.test.ts argues about the arithmetic; this is the half written in
 * SQL, which no pure test can reach: that the count starts again each calendar
 * month, and that the same material cannot be charged twice however many
 * languages it is later translated into.
 *
 * Worth a database because every way of getting it wrong is expensive and
 * quiet. Lose the date filter and the total becomes a lifetime one, so every
 * subscriber is walled a few months in having paid all along. Lose the
 * `billed_at is null` guard and "every language included" quietly becomes
 * "every language billed", which is the promise the pricing page makes in bold.
 *
 * Runs only when DATABASE_URL is set:
 *   npm run test:db
 */

const HAS_DB = Boolean(process.env.DATABASE_URL)
const org = `test_org_${randomBytes(6).toString('hex')}`
let projectId = ''

async function newOrg(id: string) {
  await query(
    'insert into "organization" ("id", "name", "slug", "createdAt") values ($1, $2, $3, now())',
    [id, `Productora ${id.slice(-4)}`, id],
  )
  const row = await queryOne<{ id: string }>(
    'insert into projects (org_id, name) values ($1, $2) returning id',
    [id, 'Facturación'],
  )
  return row!.id
}

/** An upload with a known duration, not yet charged. */
async function newMedia(orgId: string, seconds: number) {
  const row = await queryOne<{ id: string }>(
    `insert into media (org_id, storage_key, filename, duration_seconds)
     values ($1, $2, $3, $4) returning id`,
    [orgId, `test/${randomBytes(8).toString('hex')}.mp3`, 'reel.mp3', seconds],
  )
  return row!.id
}

async function newSequence(orgId: string, project: string) {
  const row = await queryOne<{ id: string }>(
    `insert into sequences (org_id, project_id, name, source_lang, target_langs, fps, data)
     values ($1, $2, $3, 'en', '{}', 25, '{}'::jsonb) returning id`,
    [orgId, project, 'Importado'],
  )
  return row!.id
}

before(async () => {
  if (!HAS_DB) return
  await requireDisposableDatabase()
  projectId = await newOrg(org)
})

after(async () => {
  if (!HAS_DB) return
  // Everything cascades from the organisation.
  await query('delete from "organization" where id = $1', [org])
  await db().end()
})

describe('the minutes a plan includes', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('charges an upload once, however often it is asked for', async () => {
    const media = await newMedia(org, 600)

    assert.equal(await billMedia(org, media, 600), 600)
    // The second call is what a sixth language looks like from here.
    assert.equal(await billMedia(org, media, 600), 0)
    assert.equal(await currentMonthMediaSeconds(org), 600)
  })

  it('charges imported subtitles against the sequence, also once', async () => {
    const sequence = await newSequence(org, projectId)

    assert.equal(await billSequence(org, sequence, 300), 300)
    assert.equal(await billSequence(org, sequence, 300), 0)
    assert.equal(await currentMonthMediaSeconds(org), 900)
  })

  it('charges what a sequence grew by, not the whole of it again', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    const soloProject = await newOrg(solo)
    try {
      // Save one cue, translate, paste the rest of the feature in, translate again.
      const sequence = await newSequence(solo, soloProject)
      assert.equal(await billSequence(solo, sequence, 5), 5)
      assert.equal(await billSequence(solo, sequence, 7_200), 7_195)
      assert.equal(await trialMediaSeconds(solo), 7_200)

      // A transcribed upload attached to a sequence pays for its span.
      const other = await newSequence(solo, soloProject)
      const media = await newMedia(solo, 600)
      await billMedia(solo, media, 600)
      await query('update media set sequence_id = $3 where org_id = $1 and id = $2', [solo, media, other])
      assert.equal(await billSequence(solo, other, 590), 0)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  it('keeps a charge when the work it paid for is deleted', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    const soloProject = await newOrg(solo)
    try {
      const sequence = await newSequence(solo, soloProject)
      const media = await newMedia(solo, 1_800)
      await query('update media set sequence_id = $3 where org_id = $1 and id = $2', [solo, media, sequence])
      await billMedia(solo, media, 1_800)
      await billSequence(solo, await newSequence(solo, soloProject), 60)
      assert.equal(await trialMediaSeconds(solo), 1_860)

      // Otherwise transcribe, export, delete, and the trial has its minutes back.
      await query('delete from projects where org_id = $1 and id = $2', [solo, soloProject])
      assert.equal(await trialMediaSeconds(solo), 1_860)
      assert.equal(await currentMonthMediaSeconds(solo), 1_860)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  /**
   * Optimistic locking is by version counter, and the trigger on `sequences`
   * bumps it on every UPDATE — including the one that records a charge. Left
   * alone, translating your own work told you somebody else had saved first,
   * with nobody else there. A conflict warning that cries wolf is worse than
   * none, because the next real one gets clicked through.
   */
  it('does not spend the version the editor is holding', async () => {
    // Its own organisation: the totals the tests above assert are cumulative,
    // and a charge booked here would move them.
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    const soloProject = await newOrg(solo)

    try {
      const sequence = await newSequence(solo, soloProject)
      const before = await queryOne<{ version: number }>(
        'select version from sequences where org_id = $1 and id = $2',
        [solo, sequence],
      )

      await billSequence(solo, sequence, 120)

      const after = await queryOne<{ version: number }>(
        'select version from sequences where org_id = $1 and id = $2',
        [solo, sequence],
      )
      assert.equal(after!.version, before!.version)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  it('forgets what was charged last month', async () => {
    const media = await newMedia(org, 9_000)
    await billMedia(org, media, 9_000)
    // Backdated by hand: billMedia always writes now(), and the whole question
    // here is what happens to a charge on the far side of the boundary.
    await query(
      `update billed_material set billed_at = date_trunc('month', now()) - interval '1 day'
        where org_id = $1 and media_id = $2`,
      [org, media],
    )

    assert.equal(await currentMonthMediaSeconds(org), 900)
    // The trial has no clock, so the same row still counts against it.
    assert.equal(await trialMediaSeconds(org), 9_900)
  })

  it('turns the month over at midnight in Spain, not in UTC', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    await newOrg(solo)
    try {
      const early = await newMedia(solo, 60)
      const late = await newMedia(solo, 120)
      await billMedia(solo, early, 60)
      await billMedia(solo, late, 120)
      // Half an hour either side of midnight on the 1st, Madrid time: before
      // UTC's month began, so a UTC cut put both in the month gone.
      await query(
        `update billed_material
            set billed_at = date_trunc('month', now(), 'Europe/Madrid')
                            + case when media_id = $2 then interval '-30 minutes' else interval '30 minutes' end
          where org_id = $1`,
        [solo, early],
      )
      assert.equal(await currentMonthMediaSeconds(solo), 120)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  it('keeps one organisation’s month out of another’s', async () => {
    const other = `test_org_${randomBytes(6).toString('hex')}`
    const otherProject = await newOrg(other)

    try {
      await billSequence(other, await newSequence(other, otherProject), 40_000)

      // Otherwise a busy neighbour spends this organisation's plan for them.
      assert.equal(await currentMonthMediaSeconds(org), 900)
      assert.equal(await currentMonthMediaSeconds(other), 40_000)
    } finally {
      await query('delete from "organization" where id = $1', [other])
    }
  })

  it('refuses to charge another organisation’s material', async () => {
    const other = `test_org_${randomBytes(6).toString('hex')}`
    await newOrg(other)

    try {
      const theirs = await newMedia(other, 1_200)

      // The org id comes from the session and the material id from a request,
      // so this is the exact shape a crafted mediaId would arrive in.
      assert.equal(await billMedia(org, theirs, 1_200), 0)
      assert.equal(await currentMonthMediaSeconds(other), 0)

      // Left untouched for its real owner, rather than quietly consumed.
      assert.equal(await billMedia(other, theirs, 1_200), 1_200)
    } finally {
      await query('delete from "organization" where id = $1', [other])
    }
  })
})

describe('the minutes a transcription holds before it is paid for', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  const trial = (used: number) => used < 1_800

  it('lets one of two jobs started together take the last of the trial', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    await newOrg(solo)
    try {
      const [a, b] = [await newMedia(solo, 1_800), await newMedia(solo, 1_800)]
      const holds = await Promise.all([
        holdMedia(solo, a, 1_800, 'ever', trial),
        holdMedia(solo, b, 1_800, 'ever', trial),
      ])
      // Without the lock both see nothing spent, and we pay for an hour the trial covered half of.
      assert.equal(holds.filter(h => typeof h === 'string').length, 1)
      assert.equal(holds.filter(h => h === false).length, 1)
      assert.equal(await trialMediaSeconds(solo), 1_800)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  it('swaps the hold for the real charge, and gives it back when the job fails', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    await newOrg(solo)
    try {
      const done = await newMedia(solo, 1_000)
      const hold = await holdMedia(solo, done, 1_000, 'ever', trial)
      assert.equal(typeof hold, 'string')
      assert.equal(await billMedia(solo, done, 640, hold as string), 640)
      assert.equal(await trialMediaSeconds(solo), 640, 'the real length, not the declared one, and not both')

      const failed = await newMedia(solo, 500)
      const lost = await holdMedia(solo, failed, 500, 'ever', trial)
      assert.equal(await trialMediaSeconds(solo), 1_140)
      await releaseHold(solo, lost as string)
      assert.equal(await trialMediaSeconds(solo), 640)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  it('stops counting a hold whose function died before it could let go', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    await newOrg(solo)
    try {
      const media = await newMedia(solo, 900)
      const hold = await holdMedia(solo, media, 900, 'ever', trial)
      await query(`update billed_material set held_until = now() - make_interval(secs => 1) where org_id = $1 and id = $2`, [solo, hold])
      assert.equal(await trialMediaSeconds(solo), 0)
      assert.equal(await currentMonthMediaSeconds(solo), 0)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })

  it('holds nothing for an upload already paid for', async () => {
    const solo = `test_org_${randomBytes(6).toString('hex')}`
    await newOrg(solo)
    try {
      const media = await newMedia(solo, 300)
      await billMedia(solo, media, 300)
      // Transcribing it again costs no minutes, so it must not hold any either.
      assert.equal(await holdMedia(solo, media, 300, 'ever', trial), null)
      assert.equal(await trialMediaSeconds(solo), 300)
    } finally {
      await query('delete from "organization" where id = $1', [solo])
    }
  })
})
