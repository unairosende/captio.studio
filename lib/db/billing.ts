import { query, queryOne, requireOrg, transaction } from './client.ts'

/**
 * Where a month starts. The customers are in Spain, and the database clock is
 * UTC: cut there, the minutes of a new month only arrived at one or two in the
 * morning of the 1st, and a job at 00:30 counted against the month just gone.
 */
export const BILLING_TZ = 'Europe/Madrid'

// ── Subscriptions ──────────────────────────────────────────────────────────

export type SubscriptionStatus = 'active' | 'trialing' | 'past_due' | 'canceled' | 'incomplete'

export interface SubscriptionRow {
  id: string
  org_id: string
  stripe_customer_id: string
  status: SubscriptionStatus
  plan: string
  seats: number
  current_period_end: string | null
  /** When a cancelled-but-still-live subscription ends; null while it renews. */
  cancel_at: string | null
  created_at: string
  updated_at: string
}

const LIVE: SubscriptionStatus[] = ['active', 'trialing']

/** The subscription that currently entitles an org to use the product, if any. */
export async function getLiveSubscription(orgId: string): Promise<SubscriptionRow | null> {
  return queryOne<SubscriptionRow>(
    `select * from subscriptions
      where org_id = $1 and status = any($2)
      order by created_at desc
      limit 1`,
    [requireOrg(orgId), LIVE],
  )
}

/**
 * The most recent subscription of any status.
 *
 * Erasure needs the id to cancel at Stripe, and a `past_due` one is as billable
 * as an active one — `getLiveSubscription` deliberately hides both, so it is the
 * wrong question here. Newest first, because an org that resubscribed after
 * cancelling has more than one row and only the last one is still live at Stripe.
 */
export async function latestSubscription(orgId: string): Promise<SubscriptionRow | null> {
  return queryOne<SubscriptionRow>(
    `select * from subscriptions where org_id = $1 order by created_at desc limit 1`,
    [requireOrg(orgId)],
  )
}

/**
 * The Stripe customer this organisation already has, if any.
 *
 * Deliberately ignores status: a cancelled subscription still identifies the
 * customer, and creating a second Stripe customer for the same organisation
 * splits its billing history and its saved payment methods in two. Failing a
 * subscription, the one its first checkout made (keepStripeCustomer).
 */
export async function getStripeCustomerId(orgId: string): Promise<string | null> {
  const row = await queryOne<{ stripe_customer_id: string | null }>(
    `select coalesce(
       (select stripe_customer_id from subscriptions where org_id = $1 order by created_at desc limit 1),
       (select stripe_customer_id from billing_customers where org_id = $1)
     ) as stripe_customer_id`,
    [requireOrg(orgId)],
  )
  return row?.stripe_customer_id ?? null
}

/**
 * Remember the customer a checkout just created, and return the one to use:
 * this one, or the one another checkout of the same organisation kept first.
 */
export async function keepStripeCustomer(orgId: string, customerId: string): Promise<string> {
  const [row] = await query<{ stripe_customer_id: string }>(
    `insert into billing_customers (org_id, stripe_customer_id) values ($1, $2)
     on conflict (org_id) do update set org_id = excluded.org_id
     returning stripe_customer_id`,
    [requireOrg(orgId), customerId],
  )
  return row.stripe_customer_id
}

/**
 * Record what Stripe says, keyed by the Stripe subscription id.
 *
 * Webhooks arrive out of order and more than once, so this must be idempotent:
 * the same event replayed has to leave the same row, not a second one. And an
 * ended subscription stays ended: Stripe never brings one back (a new one gets
 * a new id), so an `updated` that failed once and is retried after `deleted`
 * landed is stale news. Written over the cancellation, it would leave a
 * cancelled plan live and free for good. Null when that is what was refused.
 */
export async function upsertSubscription(input: {
  id: string
  orgId: string
  stripeCustomerId: string
  status: SubscriptionStatus
  plan: string
  seats?: number
  currentPeriodEnd?: string | null
  cancelAt?: string | null
}): Promise<SubscriptionRow | null> {
  const rows = await query<SubscriptionRow>(
    `insert into subscriptions
       (id, org_id, stripe_customer_id, status, plan, seats, current_period_end, cancel_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (id) do update set
       status             = excluded.status,
       plan               = excluded.plan,
       seats              = excluded.seats,
       current_period_end = excluded.current_period_end,
       cancel_at          = excluded.cancel_at,
       updated_at         = now()
     where subscriptions.status <> all($9::text[])
     returning *`,
    [
      input.id,
      requireOrg(input.orgId),
      input.stripeCustomerId,
      input.status,
      input.plan,
      input.seats ?? 1,
      input.currentPeriodEnd ?? null,
      input.cancelAt ?? null,
      ENDED,
    ],
  )
  return rows[0] ?? null
}

/** The statuses Stripe never leaves. */
const ENDED = ['canceled', 'incomplete_expired']

// ── Usage ──────────────────────────────────────────────────────────────────

export type UsageKind = 'translate' | 'transcribe'

export interface UsageEventInput {
  orgId: string
  /**
   * The sequence the work was done on, where there is one.
   *
   * Optional because a translation can be run before anything has been saved.
   * The column is `on delete set null`: deleting a sequence must not delete the
   * record of what was spent on it, or a past month's bill changes retroactively.
   */
  sequenceId?: string | null
  userId?: string | null
  kind: UsageKind
  model?: string | null
  unitsIn?: number
  unitsOut?: number
  costUsd?: number
  /**
   * Subtitles handled, for a translation.
   *
   * Separate from the token counts because it answers a different question.
   * Tokens say what the provider charged; cues say how much of what the
   * customer was sold has been spent, and no arithmetic turns one into the
   * other.
   */
  cues?: number
}

/**
 * Metering write.
 *
 * A metering failure must never fail the user's request: the translation
 * already happened and the customer should get it. A dropped row costs an
 * under-count; a thrown error here costs a translation the provider already
 * billed us for.
 */
export async function logUsage(input: UsageEventInput): Promise<void> {
  try {
    await query(
      `insert into usage_events
         (org_id, sequence_id, user_id, kind, model, units_in, units_out, cost_usd, cues)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        requireOrg(input.orgId),
        input.sequenceId ?? null,
        input.userId ?? null,
        input.kind,
        input.model ?? null,
        input.unitsIn ?? 0,
        input.unitsOut ?? 0,
        input.costUsd ?? 0,
        input.cues ?? 0,
      ],
    )
  } catch (err) {
    console.error('usage_events insert failed', err)
  }
}

export interface UsageByMonth {
  month: string
  kind: UsageKind
  model: string | null
  units_in: string
  units_out: string
  cost_usd: string
  /**
   * Subtitles handled, and zero on a transcription row.
   *
   * The one figure a customer can check against their own files, which is why a
   * report cannot be built without it: `units_in` means seconds of audio on a
   * transcribe row and prompt tokens on a translate row, and no reader should be
   * expected to know that.
   */
  cues: string
  calls: string
}

export async function usageByMonth(orgId: string, months = 12): Promise<UsageByMonth[]> {
  return query<UsageByMonth>(
    `select to_char(created_at at time zone $3, 'YYYY-MM') as month,
            kind,
            model,
            sum(units_in)  as units_in,
            sum(units_out) as units_out,
            sum(cost_usd)  as cost_usd,
            sum(cues)      as cues,
            count(*)       as calls
       from usage_events
      where org_id = $1
        and created_at >= date_trunc('month', now(), $3) - make_interval(months => $2::int)
      group by month, kind, model
      -- Named rather than ordinal: ordering by a position means the next column
      -- added above this line quietly sorts the report by something else.
      order by month desc, cost_usd desc`,
    [requireOrg(orgId), months, BILLING_TZ],
  )
}

/**
 * Charge a piece of material, once and only once.
 *
 * `billed_at is null` is the whole mechanism: the second call for the same
 * upload updates no rows and returns nothing, so translating it into a seventh
 * language costs nothing. That is how "every language included" survives
 * contact with a future caller who does not know it was promised.
 *
 * The duration is the one the server measured from the provider's own answer,
 * never `media.duration_seconds`: that column is filled from the browser at
 * upload time, and a billing quantity the browser supplies is a billing
 * quantity the browser can set to one second.
 *
 * Returns the seconds this call actually charged — zero when the material had
 * already been paid for.
 */
export async function billMedia(
  orgId: string,
  mediaId: string,
  seconds: number,
  holdId: string | null = null,
): Promise<number> {
  // The charge and its record in one statement: billed_material is what the
  // allowance is summed from, and it outlives the upload (see migration 0021).
  // The hold holdMedia placed goes in the same statement, so the minutes are
  // never counted twice nor, for a moment, not at all.
  const row = await queryOne<{ seconds: number }>(
    `with released as (
       delete from billed_material
        where org_id = $1 and id = $4 and held_until is not null
     ),
     charged as (
       update media
          set billed_seconds = $3,
              billed_at      = now()
        where org_id = $1 and id = $2 and billed_at is null
        returning org_id, id, billed_seconds
     )
     insert into billed_material (org_id, media_id, seconds)
     select org_id, id, billed_seconds from charged where billed_seconds > 0
     returning seconds`,
    [requireOrg(orgId), mediaId, Math.max(0, Math.ceil(seconds)), holdId],
  )
  return row?.seconds ?? 0
}

/** How long a hold counts: the transcription's maxDuration, and room to spare. */
const HOLD_SECONDS = 600

/**
 * Put an upload's declared length against the allowance before the provider
 * is paid.
 *
 * The allowance is checked before a transcription and charged after it, minutes
 * later. Without this, ten jobs started at once with one minute left all pass
 * the check, and we pay the provider for ten that the trial covered one of.
 * Locked per organisation, so the count and the hold cannot interleave with
 * another job's; `fits` is the allowance's own test, applied to the count as it
 * stands once the lock is ours.
 *
 * shortcut: the declared length comes from the browser (see billMedia), so a
 * crafted request can hold one second; the real charge still lands, and the
 * spend cap bounds the rest. Upgrade if uploads ever get measured server-side.
 *
 * The hold's id, null when the upload is already paid for and nothing needs
 * holding, false when the allowance had run out by the time the lock was ours.
 */
export async function holdMedia(
  orgId: string,
  mediaId: string,
  seconds: number,
  since: 'ever' | 'month',
  fits: (usedSeconds: number) => boolean,
): Promise<string | null | false> {
  return transaction(async run => {
    await run('select pg_advisory_xact_lock(hashtext($1))', [requireOrg(orgId)])
    const [used] = await run<{ total: number }>(
      `select coalesce(sum(seconds), 0)::int as total
         from billed_material
        where org_id = $1
          and (held_until is null or held_until > now())
          and ($2::boolean or billed_at >= date_trunc('month', now(), $3))`,
      [requireOrg(orgId), since === 'ever', BILLING_TZ],
    )
    if (!fits(used.total)) return false

    const [hold] = await run<{ id: string }>(
      `insert into billed_material (org_id, media_id, seconds, held_until)
       select org_id, id, $3, now() + make_interval(secs => $4)
         from media
        where org_id = $1 and id = $2 and billed_at is null
       returning id`,
      [requireOrg(orgId), mediaId, Math.max(1, Math.ceil(seconds)), HOLD_SECONDS],
    )
    return hold?.id ?? null
  })
}

/** Give back what holdMedia held, when the transcription did not happen. */
export async function releaseHold(orgId: string, holdId: string): Promise<void> {
  await query(
    `delete from billed_material where org_id = $1 and id = $2 and held_until is not null`,
    [requireOrg(orgId), holdId],
  )
}

/**
 * The same, for material that arrived as subtitles rather than as audio.
 *
 * The duration is the span of the cues, computed by the caller from the saved
 * sequence — never from the request. A billing quantity the browser supplies is
 * a billing quantity the browser can set to zero.
 *
 * Charges what the span has grown beyond what is already paid for — this
 * sequence's own `billed_seconds` plus the transcribed uploads attached to it —
 * so translating again costs nothing, and saving one cue, translating, then
 * pasting in the rest of a feature does not get the rest free. Locked, so two
 * batches of the same translation arriving at once charge the growth once.
 */
export async function billSequence(
  orgId: string,
  sequenceId: string,
  seconds: number,
): Promise<number> {
  return transaction(async run => {
    const [paid] = await run<{ seconds: number }>(
      `select s.billed_seconds
            + coalesce((select sum(m.billed_seconds) from media m
                         where m.org_id = $1 and m.sequence_id = s.id), 0)::int as seconds
         from sequences s
        where s.org_id = $1 and s.id = $2
          for update of s`,
      [requireOrg(orgId), sequenceId],
    )
    if (!paid) return 0
    const growth = Math.max(0, Math.ceil(seconds) - paid.seconds)
    if (!growth) return 0

    // Only billing columns change, so the version the editor holds stays valid (0009).
    await run(
      `update sequences
          set billed_seconds = billed_seconds + $3,
              billed_at      = coalesce(billed_at, now())
        where org_id = $1 and id = $2`,
      [requireOrg(orgId), sequenceId, growth],
    )
    await run(
      `insert into billed_material (org_id, sequence_id, seconds) values ($1, $2, $3)`,
      [requireOrg(orgId), sequenceId, growth],
    )
    return growth
  })
}

/**
 * Mark a sequence as already paid for, because its audio was.
 *
 * Called when a saved sequence is attached to an upload. Without it the same
 * material would be charged twice — once as minutes of audio at transcription,
 * again as a span of cues the first time somebody translated it — and the
 * customer would have no way of telling which of the two was the mistake.
 *
 * Zero seconds rather than the duration: the minutes are already recorded
 * against the media row, and counting them here as well would double the
 * month's consumption for every transcribed job.
 *
 * Only when an upload attached to it was charged. A picture swapped under an
 * imported SRT was uploaded and never transcribed; marking that paid would
 * make every translation of the import free.
 */
export async function markSequencePaid(orgId: string, sequenceId: string): Promise<void> {
  await query(
    `update sequences set billed_seconds = 0, billed_at = now()
      where org_id = $1 and id = $2 and billed_at is null
        and exists (select 1 from media
                     where org_id = $1 and sequence_id = $2 and billed_at is not null)`,
    [requireOrg(orgId), sequenceId],
  )
}

/**
 * Material charged in the current calendar month, in seconds.
 *
 * A calendar month rather than the Stripe billing period: the pricing page says
 * "per month", and an allowance turning over on whichever day somebody happened
 * to subscribe is a different promise from the one they read.
 *
 * Summed across both places material can enter from — an upload and an import —
 * because they spend the same pool. From billed_material rather than the media
 * and sequences rows, which a deletion takes with it and so gave the minutes back.
 */
export async function currentMonthMediaSeconds(orgId: string): Promise<number> {
  const row = await queryOne<{ total: string }>(
    `select coalesce(sum(seconds), 0) as total
       from billed_material
      where org_id = $1 and billed_at >= date_trunc('month', now(), $2)
        and (held_until is null or held_until > now())`,
    [requireOrg(orgId), BILLING_TZ],
  )
  return Number(row?.total ?? 0)
}

/**
 * Everything this organisation has ever spent against the free trial.
 *
 * Counted over the whole history rather than a window, because the trial has no
 * clock: it is an amount, and an amount that refilled monthly would be a free
 * plan with extra steps.
 */
export async function trialMediaSeconds(orgId: string): Promise<number> {
  const row = await queryOne<{ total: string }>(
    `select coalesce(sum(seconds), 0) as total from billed_material
      where org_id = $1 and (held_until is null or held_until > now())`,
    [requireOrg(orgId)],
  )
  return Number(row?.total ?? 0)
}

/** Everything spent at our providers for this organisation, ever: the trial's ceiling has no clock. */
export async function totalCostUsd(orgId: string): Promise<number> {
  const row = await queryOne<{ total: string }>(
    `select coalesce(sum(cost_usd), 0) as total from usage_events where org_id = $1`,
    [requireOrg(orgId)],
  )
  return Number(row?.total ?? 0)
}

/** Spend in the current calendar month, for quota enforcement. */
export async function currentMonthCostUsd(orgId: string): Promise<number> {
  const row = await queryOne<{ total: string }>(
    `select coalesce(sum(cost_usd), 0) as total
       from usage_events
      where org_id = $1 and created_at >= date_trunc('month', now(), $2)`,
    [requireOrg(orgId), BILLING_TZ],
  )
  return Number(row?.total ?? 0)
}
