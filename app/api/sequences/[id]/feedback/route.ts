import { NextResponse, type NextRequest } from 'next/server'

import { sequenceAdminRefusal } from '@/lib/auth/sequence-admin'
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

export async function POST(req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id } = await params
  const refused = await sequenceAdminRefusal(ctx, id, 'aplicar el feedback del cliente')
  if (refused) return refused

  // The proposals the panel showed: one rewritten since is not applied unseen.
  const body = await req.json().catch(() => null)
  const ids = Array.isArray(body?.ids) ? body.ids.filter((v: unknown): v is string => typeof v === 'string').slice(0, 5000) : undefined

  const result = await applyFeedback(ctx.orgId, id, ctx.userId, ids)
  if (!result) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })
  return NextResponse.json(result)
}
