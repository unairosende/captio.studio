import { NextResponse, type NextRequest } from 'next/server'

import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { discardSuggestion } from '@/lib/db/suggestions'

/**
 * Turn down one of a client's proposals before applying the rest. Team only:
 * a client takes back their own by putting the line back as it was.
 */

interface Params {
  params: Promise<{ id: string; suggestionId: string }>
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id, suggestionId } = await params
  if (!(await discardSuggestion(ctx.orgId, id, suggestionId))) {
    return NextResponse.json({ error: 'Esa propuesta ya no está' }, { status: 404 })
  }
  return NextResponse.json({ ok: true })
}
