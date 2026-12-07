import { NextResponse, type NextRequest } from 'next/server'

import { sequenceAdminRefusal } from '@/lib/auth/sequence-admin'
import { authErrorResponse, isAdmin, requireOrgContext } from '@/lib/auth/session'
import { linkScope, revokeLink } from '@/lib/db/review-links'

/**
 * Revoke a review link.
 *
 * DELETE in HTTP, revoke in the database: the row stays, marked, because the
 * comments that came through it keep their provenance and "who let this
 * person in, and when" is a question worth being able to answer later.
 */

interface Params {
  params: Promise<{ id: string; linkId: string }>
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id, linkId } = await params
  // Whoever could hand the link out can take it back: see the POST beside this.
  const scope = await linkScope(ctx.orgId, id, linkId)
  if (scope === undefined) return NextResponse.json({ error: 'Link not found' }, { status: 404 })
  if (scope) {
    const refused = await sequenceAdminRefusal(ctx, scope, 'retirar su enlace')
    if (refused) return refused
  } else if (!isAdmin(ctx)) {
    return NextResponse.json({ error: 'Solo los administradores del equipo pueden retirar enlaces a todo el proyecto.' }, { status: 403 })
  }
  const gone = await revokeLink(ctx.orgId, id, linkId)
  if (!gone) return NextResponse.json({ error: 'Link not found' }, { status: 404 })

  return NextResponse.json({ ok: true })
}
