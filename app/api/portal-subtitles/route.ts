import { NextResponse, type NextRequest } from 'next/server'

import { sequenceAdminRefusal } from '@/lib/auth/sequence-admin'
import { authErrorResponse, requireOrgContext, requireUser } from '@/lib/auth/session'
import { linkForSequence } from '@/lib/db/review-links'
import { UnknownProjectError } from '@/lib/db/sequences'
import { portalConfig, readPortalReply, readPortalSend } from '@/lib/portalSend'
import { SITE_URL } from '@/lib/site'

/**
 * «Enviar al portal»: hand one language's subtitles to the video in Keweke's
 * client portal that the sequence was opened from. See lib/portalSend.ts.
 *
 * Team only, and only the organisation the portal belongs to: with the key
 * attached, the portal takes what arrives as Keweke's own, and a language a
 * client already sees is replaced in front of them. Not reachable from a
 * review link, which never has an organisation session.
 *
 * With the subtitles goes the client's way into reviewing them: a review link
 * to this one sequence (linkForSequence), which the portal shows beside the
 * video. A link to the project would list every sequence in it, and the team
 * picks the project freely when it imports — other clients' work included.
 */
export async function POST(req: NextRequest) {
  let ctx, user
  try {
    ctx = await requireOrgContext()
    user = await requireUser()
  } catch (err) {
    return authErrorResponse(err)
  }

  // 409, not 404: lib/api answers a 404 with «Eso ya no existe», and this one has a reason to give.
  const config = portalConfig()
  if (!config || ctx.orgId !== config.orgId) {
    return NextResponse.json({ error: 'Esta cuenta no tiene un portal conectado.' }, { status: 409 })
  }

  const send = readPortalSend(await req.json().catch(() => null))
  if (!send) return NextResponse.json({ error: 'Faltan el vídeo, el idioma o los subtítulos.' }, { status: 400 })

  // Sending is the administrator's. A sequence never saved has nobody else's say to override.
  if (send.sequence) {
    const refused = await sequenceAdminRefusal(ctx, send.sequence, 'enviarla al portal')
    if (refused && refused.status !== 404) return refused
  }

  // A sequence never saved, or deleted meanwhile, sends the subtitles without a review.
  const link = send.sequence
    ? await linkForSequence(ctx.orgId, send.sequence, ctx.userId).catch((err: unknown) => {
        if (err instanceof UnknownProjectError) return null
        throw err
      })
    : null

  const res = await fetch(config.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
    body: JSON.stringify({
      op: 'subtitulo_guardar',
      captio: true,
      id: send.project,
      file: send.file,
      idioma: send.idioma,
      texto: send.texto,
      nombre: send.nombre,
      etiqueta: send.etiqueta,
      // Who pressed it, for the portal's record; it grants nothing there.
      autor: user.email,
      revision: link ? { url: `${SITE_URL}/r/${link.token}/${link.sequence_id}`, caduca: link.expires_at } : null,
    }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null)

  if (!res) return NextResponse.json({ error: 'El portal no responde. Prueba otra vez en un momento.' }, { status: 502 })
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: unknown } | null
    const said = typeof body?.error === 'string' ? body.error : ''
    const error = res.status === 401
      ? 'El portal no reconoce a captio: la clave no coincide.'
      : said || `El portal no lo ha guardado (${res.status}).`
    return NextResponse.json({ error }, { status: 502 })
  }
  return NextResponse.json({ ok: true, ...readPortalReply(await res.json().catch(() => null), config.url) })
}
