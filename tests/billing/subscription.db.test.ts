import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { getStripeCustomerId, keepStripeCustomer, latestSubscription, upsertSubscription } from '../../lib/db/billing.ts'
import { db, query } from '../../lib/db/client.ts'
import { requireDisposableDatabase } from '../support/disposable-db.ts'

/**
 * What the Stripe webhook writes, against a real Postgres.
 *
 * Webhooks arrive out of order: an `updated` that failed once is retried after
 * the `deleted` that followed it. Written over the cancellation, it would leave
 * a cancelled plan live — and free — for good.
 *
 *   npm run test:db
 */

const HAS_DB = Boolean(process.env.DATABASE_URL)
const org = `test_org_${randomBytes(6).toString('hex')}`

before(async () => {
  if (!HAS_DB) return
  await requireDisposableDatabase()
  await query(
    'insert into "organization" ("id", "name", "slug", "createdAt") values ($1, $2, $3, now())',
    [org, `Productora ${org.slice(-4)}`, org],
  )
})

after(async () => {
  if (!HAS_DB) return
  await query('delete from "organization" where id = $1', [org])
  await db().end()
})

describe('the subscription a webhook records', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('stays cancelled when a stale update arrives after the cancellation', async () => {
    const id = `sub_test_${randomBytes(6).toString('hex')}`
    const base = { id, orgId: org, stripeCustomerId: 'cus_test', plan: 'individual' }

    await upsertSubscription({ ...base, status: 'active' })
    await upsertSubscription({ ...base, status: 'canceled' })
    assert.equal(await upsertSubscription({ ...base, status: 'active' }), null, 'the stale update is refused')

    assert.equal((await latestSubscription(org))?.status, 'canceled')
  })

  it('still records every change while the subscription is live', async () => {
    const id = `sub_test_${randomBytes(6).toString('hex')}`
    const base = { id, orgId: org, stripeCustomerId: 'cus_test', plan: 'individual' }

    await upsertSubscription({ ...base, status: 'incomplete' })
    const row = await upsertSubscription({ ...base, status: 'active', plan: 'studio' })
    assert.equal(row?.status, 'active')
    assert.equal(row?.plan, 'studio')
  })
})

describe('the Stripe customer of an organisation', { skip: !HAS_DB && 'DATABASE_URL not set' }, () => {
  it('is kept from the first checkout, and a second one gets the first', async () => {
    const mine = `test_org_${randomBytes(6).toString('hex')}`
    await query('insert into "organization" ("id", "name", "slug", "createdAt") values ($1, $2, $3, now())', [mine, 'Otra', mine])
    try {
      assert.equal(await getStripeCustomerId(mine), null)
      assert.equal(await keepStripeCustomer(mine, 'cus_first'), 'cus_first')
      assert.equal(await keepStripeCustomer(mine, 'cus_second'), 'cus_first', 'an abandoned checkout leaves its customer for the next')
      assert.equal(await getStripeCustomerId(mine), 'cus_first')
    } finally {
      await query('delete from "organization" where id = $1', [mine])
    }
  })
})

