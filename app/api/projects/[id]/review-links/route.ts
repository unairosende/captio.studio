import { NextResponse, type NextRequest } from 'next/server'

import { sequenceAdminRefusal } from '@/lib/auth/sequence-admin'
import { authErrorResponse, isAdmin, requireOrgContext } from '@/lib/auth/session'
import { createLink, linkForSequence, listLinks } from '@/lib/db/review-links'
import { UnknownProjectError } from '@/lib/db/sequences'

/**
 * The review links of one project: list them, make one.
 *
 * Any member may share a project with a client — it is the everyday act of
 * delivering work, not an administrative one. The link is created inside a
 * scoped INSERT, so a project id from another organisation is not found rather
 * than shared.
 *
 * With a `sequenceId`, the link opens that sequence and no other — what the
 * editor's «Enlace de revisión» asks for — and the one it already has is
 * handed back while it has time left, as «Enviar al portal» does.
 */

interface Params {
  params: Promise<{ id: string }>
}

/** A name for the link, not a description of it. */
const MAX_LABEL = 80

export async function GET(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const links = await listLinks(ctx.orgId, (await params).id)
  return NextResponse.json({ links })
}

export async function POST(req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id } = await params
  const body = await req.json().catch(() => null)

  // A link to one sequence is its administrator's to hand out; one to the whole
  // project opens sequences other people administer, so it is the organisation's.
  if (typeof body?.sequenceId === 'string') {
    const refused = await sequenceAdminRefusal(ctx, body.sequenceId, 'enviarla al cliente')
    if (refused) return refused
  } else if (!isAdmin(ctx)) {
    return NextResponse.json({ error: 'Solo los administradores del equipo pueden crear enlaces a todo el proyecto.' }, { status: 403 })
  }

  try {
    if (typeof body?.sequenceId === 'string') {
      const link = await linkForSequence(ctx.orgId, body.sequenceId, ctx.userId, 'Secuencia')
      // Found through the sequence: it has to be this project's, as the URL says.
      if (link.project_id !== id) throw new UnknownProjectError()
      return NextResponse.json({ link }, { status: 201 })
    }
    const link = await createLink(ctx.orgId, {
      projectId: id,
      label: typeof body?.label === 'string' ? body.label.trim().slice(0, MAX_LABEL) : null,
      canEdit: typeof body?.canEdit === 'boolean' ? body.canEdit : true,
      createdBy: ctx.userId,
    })
    return NextResponse.json({ link }, { status: 201 })
  } catch (err) {
    if (err instanceof UnknownProjectError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    throw err
  }
}
