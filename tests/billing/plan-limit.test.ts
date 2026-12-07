import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  allowanceFor,
  monthlyFrom,
  paywallResponse,
  spendCapUsd,
  type Entitlement,
} from '../../lib/entitlement.ts'
import { PLANS, TRIAL } from '../../lib/plans.ts'

/**
 * The plans sell minutes of material a month, and /pricing prints the figure.
 * Until this wall existed the number meant nothing: a subscription bought an
 * unbounded amount of provider spend, and the only account we ever refused was
 * one that had not paid.
 *
 * `monthlyFrom` is given SECONDS and reports MINUTES, because that is how the
 * two sides arrive: the database counts seconds of material, the customer was
 * sold minutes.
 *
 * Both directions matter, as with the trial. A ceiling that does not hold is the
 * bug this replaced; one that falls on the wrong job stops a customer who paid.
 */

const individual = PLANS.find(p => p.id === 'individual')!

/** `used` is seconds of material, as the database counts it. */
const subscribed = (used: number): Entitlement => ({
  status: 'subscribed',
  plan: individual.id,
  remaining: null,
  monthly: monthlyFrom(individual, used),
})

describe('what is left of the month a plan includes', () => {
  it('sells a number every plan can be held to', () => {
    // Zero or missing would wall a subscriber on their first job; advertised and
    // unenforced is where this started. Neither is a plan.
    for (const plan of PLANS) {
      assert.ok(plan.monthlyMediaMinutes > 0, `${plan.id} has no monthly allowance`)
    }
  })

  it('starts at the full allowance', () => {
    assert.deepEqual(monthlyFrom(individual, 0), {
      plan: individual.name,
      limit: individual.monthlyMediaMinutes,
      used: 0,
      remaining: individual.monthlyMediaMinutes,
    })
  })

  it('never reports a negative remainder', () => {
    // A job may overshoot its allowance, so consumption above the limit is
    // expected rather than exceptional. "-15 minutes left" reads as a debt.
    const left = monthlyFrom(individual, (individual.monthlyMediaMinutes + 15) * 60)

    assert.equal(left.remaining, 0)
    assert.equal(left.used, individual.monthlyMediaMinutes + 15)
  })
})

describe('the plan’s wall', () => {
  it('lets a subscriber with allowance left translate', () => {
    const allowance = allowanceFor(subscribed(10_000), 'translate')

    assert.equal(allowance.allowed, true)
    assert.equal(allowance.status, 'subscribed')
  })

  it('refuses translation once the month is spent', () => {
    const allowance = allowanceFor(subscribed(individual.monthlyMediaMinutes * 60), 'translate')

    assert.equal(allowance.allowed, false)
    assert.equal(allowance.status, 'over-plan')
    assert.equal(allowance.monthly?.remaining, 0)
  })

  it('lets the last job overrun rather than refusing a batch that will not fit', () => {
    // The test is "is there anything left", not "is there enough" — the same
    // rule the trial follows. How long a recording runs is not known until it
    // has been transcribed, so demanding the whole cost up front would refuse
    // work nobody could have measured.
    const allowance = allowanceFor(subscribed(individual.monthlyMediaMinutes * 60 - 60), 'translate')

    assert.equal(allowance.allowed, true)
  })

  /**
   * The hole this unit was chosen to close. Transcription used to be capped
   * only during the trial, so a paid account could upload without limit at our
   * expense — the one way a customer could cost more than they paid, and
   * nothing on the pricing page said so.
   */
  it('stops transcription too, because both spend the same minutes', () => {
    const allowance = allowanceFor(subscribed(individual.monthlyMediaMinutes * 60), 'transcribe')

    assert.equal(allowance.allowed, false)
    assert.equal(allowance.status, 'over-plan')
  })

  it('leaves a plan it cannot price uncapped rather than walling a payer', () => {
    // A live subscription naming a plan this build does not know — renamed or
    // retired since the Stripe webhook wrote the row. Letting it through costs
    // one account's month of provider spend; refusing costs a paying customer
    // their deadline, for a mistake that is entirely ours.
    const unknown: Entitlement = {
      status: 'subscribed',
      plan: 'legacy_2024',
      remaining: null,
      monthly: null,
    }

    assert.equal(allowanceFor(unknown, 'translate').allowed, true)
  })
})

describe('the wall a subscriber sees', () => {
  const over = () => allowanceFor(subscribed(individual.monthlyMediaMinutes * 60), 'translate')

  it('answers 402 with the same shape the trial uses', async () => {
    const res = paywallResponse(over())

    assert.equal(res.status, 402)
    assert.equal((await res.json()).upgradeUrl, '/pricing')
  })

  it('names the plan and the number that ran out', async () => {
    const body = await paywallResponse(over()).json()

    assert.match(body.error, new RegExp(individual.name))
    assert.match(body.error, new RegExp(individual.monthlyMediaMinutes.toLocaleString('es-ES')))
    assert.equal(body.monthly.limit, individual.monthlyMediaMinutes)
  })

  it('does not tell a paying customer their free trial is over', async () => {
    // They would go to support rather than to checkout, and rightly: they pay.
    const body = await paywallResponse(over()).json()

    assert.doesNotMatch(body.error, /prueba gratuita/i)
    assert.match(body.error, /mes que viene/i)
  })

  it('says the work is still theirs', async () => {
    // Same promise the trial makes: a spent allowance stops new AI calls and
    // nothing else.
    const body = await paywallResponse(over()).json()

    assert.match(body.error, /export/i)

  })
})

describe('the most an organisation may cost us', () => {
  it('caps the trial for good and a plan at what it is sold for', () => {
    const trial: Entitlement = { status: 'trial', plan: 'prueba', remaining: { mediaSeconds: 600 }, monthly: null }
    assert.equal(spendCapUsd(trial), TRIAL.maxCostUsd)
    assert.equal(spendCapUsd({ status: 'subscribed', plan: individual.name, remaining: null, monthly: null }), individual.price)
  })

  it('leaves our own organisations and a plan it cannot price uncapped', () => {
    assert.equal(spendCapUsd({ status: 'subscribed', plan: 'ilimitado', remaining: null, monthly: null }), null)
    assert.equal(spendCapUsd({ status: 'subscribed', plan: 'Retirado', remaining: null, monthly: null }), null)
  })

  it('says which ceiling it was, trial or month', async () => {
    const base = { allowed: false, status: 'spend-cap' as const, kind: 'translate' as const, monthly: null }
    const trialWall = await paywallResponse({ ...base, remaining: { mediaSeconds: 60 } }).json()
    const planWall = await paywallResponse({ ...base, remaining: null }).json()
    assert.match(trialWall.error, /prueba/)
    assert.match(planWall.error, /este mes/)
  })
})
