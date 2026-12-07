import { NextResponse, type NextRequest } from 'next/server'

import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { applyFeedback, countSuggestions } from '@/lib/db/suggestions'

/**
 * «Aplicar feedback»: every correction the clients proposed on this sequence,
 * written into it in one numbered save (v02, v03…). See lib/db/suggestions.ts.
 *
 * Team only, and any member: taking in a client's corrections is the everyday
 * act of finishing a round, like sharing the link was. Never a guest — a
 * client applying their own proposals would be the direct edit this replaced.
 */

interface Params {
  params: Promise<{ id: string }>
}

/** How many are waiting: the editor shows «Feedback del cliente · N» while any are. */
export async function GET(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }
  return NextResponse.json({ count: await countSuggestions(ctx.orgId, (await params).id) })
}

export async function POST(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const result = await applyFeedback(ctx.orgId, (await params).id, ctx.userId)
  if (!result) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })
  return NextResponse.json(result)
}
