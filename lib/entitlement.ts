import type { Plan } from '@/types/subtitle'

import {
  currentMonthCostUsd,
  currentMonthMediaSeconds,
  getLiveSubscription,
  holdMedia,
  totalCostUsd,
  trialMediaSeconds,
  type UsageKind,
} from './db/billing.ts'
import { ownedByTeam } from './db/organizations.ts'
import { PLANS, TRIAL, UNLIMITED_ADDRESSES, UNLIMITED_DOMAINS } from './plans.ts'

/**
 * Whether an organisation may run another AI job, and why not.
 *
 * Deliberately the only place that answers this. A paywall spread across three
 * routes is a paywall with a hole in it, and the hole is always in the route
 * somebody added last.
 *
 * ONE POOL, DENOMINATED IN MINUTES OF MATERIAL.
 *
 * There used to be two ceilings measured in different things — hours of audio
 * for the trial, subtitles a month for a plan — and paid transcription was
 * capped by neither. A customer could therefore transcribe without limit at our
 * expense, and nothing on the pricing page said otherwise.
 *
 * Minutes fix both. It is the unit a producer can estimate before starting, the
 * unit every competitor quotes, and the one that covers transcription and
 * translation alike, because both spend the same material.
 *
 * Charged once per piece of material, however many languages follow — see
 * db/migrations/0008. Nothing here has to know that: the counter cannot be set
 * twice, so "every language included" holds even for a caller who never read
 * this file.
 */

export interface TrialRemaining {
  /** Seconds of material the trial has left. */
  mediaSeconds: number
}

/**
 * What a paid plan has left of the current calendar month.
 *
 * Denominated in minutes because that is what the plans are sold in — the
 * figure printed on /pricing comes from the same `monthlyMediaMinutes` this is
 * built from, so the promise and the wall cannot drift apart.
 */
export interface MonthlyAllowance {
  /** The plan's name, for the message that has to say which plan ran out. */
  plan: string
  /** Minutes of material the plan includes each month. */
  limit: number
  used: number
  /** Clamped at zero, for the same reason the trial's remainder is. */
  remaining: number
}

export interface Allowance {
  allowed: boolean
  status: 'subscribed' | 'trial' | 'exhausted' | 'over-plan' | 'spend-cap'
  /** What was being asked for — the message depends on it. */
  kind: UsageKind
  /** Null when a subscription, rather than the trial, is what is being spent. */
  remaining: TrialRemaining | null
  /** Null on the trial, and on a subscription naming a plan we cannot price. */
  monthly: MonthlyAllowance | null
}

/** What is left of the trial. Pure, so the arithmetic is testable on its own. */
export function remainingFrom(usedSeconds: number): TrialRemaining {
  return {
    // Clamped at zero: a job is allowed to overshoot its allowance (see below),
    // and a negative remainder shown to a customer reads as a debt they owe.
    mediaSeconds: Math.max(0, TRIAL.mediaMinutes * 60 - usedSeconds),
  }
}

/** What is left of a plan's month, in minutes. Pure, for the same reason. */
export function monthlyFrom(plan: Plan, usedSeconds: number): MonthlyAllowance {
  // Rounded up, so nobody is told they have minutes left that are really
  // seconds, and so this figure agrees with the one an invoice would show.
  const used = Math.ceil(usedSeconds / 60)
  return {
    plan: plan.name,
    limit: plan.monthlyMediaMinutes,
    used,
    remaining: Math.max(0, plan.monthlyMediaMinutes - used),
  }
}

/**
 * Where an organisation stands, without asking about a particular job.
 *
 * The editor needs this to show what is left *before* anything is spent. A
 * paywall nobody sees coming is the worst moment a product has: the wall
 * arrives at the exact instant somebody was trying to work.
 */
export type Entitlement =
  | { status: 'subscribed'; plan: string; remaining: null; monthly: MonthlyAllowance | null }
  | { status: 'trial'; plan: 'prueba'; remaining: TrialRemaining; monthly: null }

export async function getEntitlement(orgId: string): Promise<Entitlement> {
  // A subscription with no monthly figure is already the uncapped case — the
  // walls, the editor's meter and the dashboard all read it that way — so our
  // own organisations need nothing new downstream. Checked before the
  // subscription, so subscribing once to try the checkout does not cap them.
  if (await ownedByTeam(orgId, UNLIMITED_DOMAINS, UNLIMITED_ADDRESSES)) {
    return { status: 'subscribed', plan: 'ilimitado', remaining: null, monthly: null }
  }

  const subscription = await getLiveSubscription(orgId)
  if (subscription) {
    const plan = PLANS.find(p => p.id === subscription.plan)
    return {
      status: 'subscribed',
      // Shown to the customer, so the name they bought, not the id the row keeps.
      plan: plan?.name ?? subscription.plan,
      remaining: null,
      // A plan string this build cannot price is left uncapped rather than
      // refused. The row is written from a Stripe webhook, so it can name a plan
      // that has since been renamed or retired; walling a paying customer over
      // that costs them their deadline, while letting it through costs us one
      // month of provider spend on one account.
      monthly: plan ? monthlyFrom(plan, await currentMonthMediaSeconds(orgId)) : null,
    }
  }
  return {
    status: 'trial',
    plan: 'prueba',
    remaining: remainingFrom(await trialMediaSeconds(orgId)),
    monthly: null,
  }
}

export async function checkAllowance(orgId: string, kind: UsageKind): Promise<Allowance> {
  const entitlement = await getEntitlement(orgId)
  const allowance = allowanceFor(entitlement, kind)
  if (!allowance.allowed) return allowance

  const cap = spendCapUsd(entitlement)
  if (cap === null) return allowance
  const spent = entitlement.status === 'trial' ? await totalCostUsd(orgId) : await currentMonthCostUsd(orgId)
  return spent >= cap ? { ...allowance, allowed: false, status: 'spend-cap' } : allowance
}

/**
 * checkAllowance for a transcription, with the upload's declared length held
 * against what is left before the provider is paid — see holdMedia.
 *
 * The hold's id goes to billMedia, which swaps it for the real charge, or to
 * releaseHold if the job fails. Null when nothing was held: our own
 * organisations and a plan we cannot price have nothing to hold against.
 */
export async function reserveTranscription(
  orgId: string,
  mediaId: string,
  declaredSeconds: number,
): Promise<{ allowance: Allowance; holdId: string | null }> {
  const allowance = await checkAllowance(orgId, 'transcribe')
  if (!allowance.allowed) return { allowance, holdId: null }

  const { monthly } = allowance
  const hold = allowance.remaining
    ? await holdMedia(orgId, mediaId, declaredSeconds, 'ever', used => remainingFrom(used).mediaSeconds > 0)
    : monthly
      ? await holdMedia(orgId, mediaId, declaredSeconds, 'month', used => Math.ceil(used / 60) < monthly.limit)
      : null

  if (hold === false) {
    // Another job took what was left between the check and the lock.
    const refused: Allowance = allowance.remaining
      ? { ...allowance, allowed: false, status: 'exhausted', remaining: { mediaSeconds: 0 } }
      : { ...allowance, allowed: false, status: 'over-plan', monthly: monthly && { ...monthly, remaining: 0 } }
    return { allowance: refused, holdId: null }
  }
  return { allowance, holdId: hold }
}

/**
 * The most an organisation may cost us at our providers: the trial ever, a plan
 * in a calendar month. Null for no ceiling.
 *
 * The minutes alone do not bound it. Re-transcribing an upload already paid
 * for, or running the correction pass again and again, spends no minutes and
 * costs us every time. A plan's ceiling is what it is sold for, read as
 * dollars: whatever happens, an account never costs more than it brings in.
 * Our own organisations, and a plan this build cannot price, have none — the
 * same reasoning as their minutes (see getEntitlement).
 *
 * Only real while PRICES is set in production: with no prices every call costs
 * zero and the ceiling is never reached.
 */
export function spendCapUsd(entitlement: Entitlement): number | null {
  if (entitlement.status === 'trial') return TRIAL.maxCostUsd
  return PLANS.find(p => p.name === entitlement.plan)?.price ?? null
}

/**
 * The decision itself, given where the organisation stands.
 *
 * Split out from the round trip so both walls can be argued about without a
 * database — the trial's and the plan's. It is still only ever called from the
 * API routes: a limit enforced by the component that draws the button is not a
 * limit.
 *
 * The test is "is there anything left", not "is there enough", and it is now the
 * same test for transcription and translation because they share a pool. How
 * long a recording runs is not known until it has been transcribed, so demanding
 * the whole cost up front would refuse work nobody could have measured. The
 * overshoot is bounded by one job, and one job is cheaper than the support
 * conversation it saves.
 */
export function allowanceFor(entitlement: Entitlement, kind: UsageKind): Allowance {
  if (entitlement.status === 'subscribed') {
    const { monthly } = entitlement
    const over = monthly !== null && monthly.remaining <= 0

    return {
      allowed: !over,
      status: over ? 'over-plan' : 'subscribed',
      kind,
      remaining: null,
      monthly,
    }
  }

  const { remaining } = entitlement

  return {
    allowed: remaining.mediaSeconds > 0,
    status: remaining.mediaSeconds > 0 ? 'trial' : 'exhausted',
    kind,
    remaining,
    monthly: null,
  }
}

/**
 * The wall.
 *
 * 402 rather than 403: nothing is wrong with who they are, only with what they
 * have left. The message names what ran out and says the work is still theirs —
 * a spent allowance stops new AI calls and nothing else, so projects still open
 * and still export.
 *
 * One shape for both ceilings, two sentences. A subscriber told their free trial
 * is over would go to support rather than to checkout, and rightly.
 */
export function paywallResponse(allowance: Allowance): Response {
  const error =
    allowance.status === 'spend-cap' && allowance.remaining
      ? 'Tu prueba gratuita ha llegado al límite de uso de IA que incluye. ' +
        'Suscríbete para lanzar trabajos nuevos — tus proyectos se quedan donde están y siguen exportándose.'
      : allowance.status === 'spend-cap'
      ? 'Tu organización ha llegado al límite de uso de IA de este mes. Vuelve a estar disponible ' +
        'el mes que viene; si lo necesitas antes, escríbenos — tus proyectos se quedan donde están y siguen exportándose.'
      : allowance.status === 'over-plan' && allowance.monthly
      ? `Tu plan ${allowance.monthly.plan} incluye ` +
        `${allowance.monthly.limit.toLocaleString('es-ES')} minutos de material al mes, ` +
        'y los de este mes están gastados. La cuota vuelve a empezar el mes que viene, ' +
        'o un plan mayor la amplía ahora — tus proyectos se quedan donde están y siguen exportándose.'
      : `Tu prueba gratuita ha usado los ${TRIAL.mediaMinutes} minutos que incluye. ` +
        'Suscríbete para lanzar trabajos nuevos — tus proyectos se quedan donde están y siguen exportándose.'


  return Response.json(
    {
      error,
      trial: allowance.remaining,
      monthly: allowance.monthly,
      upgradeUrl: '/pricing',
    },
    { status: 402 },
  )
}
