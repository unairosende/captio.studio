import { NextResponse } from 'next/server'

import { getSequenceSummary } from '../db/sequences.ts'
import { canAdminSequence, onlyTheAdmin } from '../sequence-admin.ts'
import type { OrgContext } from './session.ts'

/**
 * The answer for somebody who tried what only the sequence's administrator
 * does, naming that person so the reader knows whom to ask.
 */
export function notTheAdmin(adminName: string | null | undefined, what: string): Response {
  return NextResponse.json({ error: onlyTheAdmin(adminName, what) }, { status: 403 })
}

/**
 * Null when the caller administers the sequence (or the organisation); a 404
 * when it is not this organisation's; otherwise the 403 above. Every route
 * that does what lib/sequence-admin.ts reserves asks here first.
 */
export async function sequenceAdminRefusal(ctx: OrgContext, sequenceId: string, what: string): Promise<Response | null> {
  const sequence = await getSequenceSummary(ctx.orgId, sequenceId)
  if (!sequence) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })
  if (canAdminSequence(ctx, sequence.admin_id)) return null
  return notTheAdmin(sequence.admin_name, what)
}
