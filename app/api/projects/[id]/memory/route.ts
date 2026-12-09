import { NextResponse, type NextRequest } from 'next/server'

import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { isUuid } from '@/lib/db/client'
import { getLearned } from '@/lib/db/projects'
import { listRelatedTracks } from '@/lib/db/sequences'
import { MAX_LANG } from '@/lib/lang'
import { correctedTranslations, readCues, trackIn } from '@/lib/subtitles'

interface Params {
  params: Promise<{ id: string }>
}

/**
 * The lines this project and its client's other projects have already had
 * corrected into one language — so a translation can take them as they were
 * left rather than ask the model again and have them corrected twice — and
 * the terms the project learned from its corrections (lib/subtitles/learned.ts).
 *
 * Without a language, only the terms: a transcription wants the spellings.
 * Only corrected lines: see `correctedTranslations`. Scoped by organisation
 * inside the query, so another organisation's project is simply empty.
 */
export async function GET(req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id } = await params
  const lang = req.nextUrl.searchParams.get('lang') ?? ''
  if (!isUuid(id) || lang.length > MAX_LANG) {
    return NextResponse.json({ error: 'A project is required' }, { status: 400 })
  }

  const [related, learned] = await Promise.all([lang ? listRelatedTracks(ctx.orgId, id) : [], getLearned(ctx.orgId, id)])
  const tracks = related.map(t => {
    const { subtitles, translations } = readCues(t.data)
    return { subtitles, translation: trackIn(translations, lang) }
  })

  return NextResponse.json({ memory: correctedTranslations(tracks), learned })
}
