import { NextResponse, type NextRequest } from 'next/server'

import { parseGlossary, parseVariant } from '@/app/api/projects/route'
import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { getOrgGlossary, setOrgGlossary } from '@/lib/db/org-glossary'
import { addVariant } from '@/lib/subtitles'

/**
 * Replace the glossary every project of the organisation inherits, or file one
 * misspelling under a term of it.
 *
 * Any member, like a client's glossary: the people transcribing are the ones
 * who hear the name go wrong. The organisation is the session's, never the
 * body's — there is no id here to point at somebody else's list.
 */
export async function PATCH(req: NextRequest) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const body = await req.json().catch(() => null)

  let glossary
  if (body?.glossary !== undefined) {
    glossary = parseGlossary(body.glossary)
    if (!glossary) return NextResponse.json({ error: 'glossary is malformed' }, { status: 400 })
  }

  // Read as it is now rather than as the page last saw it, so a term a
  // colleague added since is kept.
  if (body?.addVariant !== undefined) {
    const pick = parseVariant(body.addVariant)
    if (!pick) return NextResponse.json({ error: 'addVariant is malformed' }, { status: 400 })
    glossary = parseGlossary(addVariant(glossary ?? (await getOrgGlossary(ctx.orgId)), pick.term, pick.variant))
    if (!glossary) return NextResponse.json({ error: 'The glossary is full' }, { status: 400 })
  }

  if (!glossary) return NextResponse.json({ error: 'Nothing to change' }, { status: 400 })

  return NextResponse.json({ glossary: await setOrgGlossary(ctx.orgId, glossary) })
}
