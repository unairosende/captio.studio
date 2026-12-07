import { NextResponse, type NextRequest } from 'next/server'

import { guestCookie } from '@/lib/auth/actor'
import { REVIEW_LINK_EXPIRY_SECONDS } from '@/lib/auth/expiry'
import { readGuestReturn, signGuestReturn } from '@/lib/auth/guest-return'
import { getProject } from '@/lib/db/projects'
import { getGuest, getLinkByToken, registerGuest, touchGuest } from '@/lib/db/review-links'
import { guestReturnEmail, sendMail } from '@/lib/email/send'
import { SITE_URL } from '@/lib/site'

/**
 * A client says who they are.
 *
 * The link is the credential; this is the name on it. Nothing here signs
 * anybody in — the cookie names a guest row that only means something together
 * with the link's own token, which every later request must still carry.
 *
 * Reachable without a session by design (see proxy.ts): the person on the
 * other end has never had one.
 *
 * An address already signing on the link is not handed over: whoever typed it
 * gets a link mailed to it instead (GET below), so nobody holding the link can
 * write, or rewrite proposals, as another client.
 */

interface Params {
  params: Promise<{ token: string }>
}

/** Long enough for a real name; short enough not to be a paragraph pasted by mistake. */
const MAX_NAME = 80
/** RFC 5321's ceiling for an address. */
const MAX_EMAIL = 254

const looksLikeEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)

export async function POST(req: NextRequest, { params }: Params) {
  const link = await getLinkByToken((await params).token)
  if (!link) return NextResponse.json({ error: 'This link is no longer active' }, { status: 404 })

  const body = await req.json().catch(() => null)
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : ''

  if (!name || name.length > MAX_NAME) {
    return NextResponse.json({ error: 'Tell us your name' }, { status: 400 })
  }
  if (!looksLikeEmail(email) || email.length > MAX_EMAIL) {
    return NextResponse.json({ error: 'That does not look like an email address' }, { status: 400 })
  }

  const { guest, created } = await registerGuest(link.org_id, link.id, { name, email })

  if (!created) {
    const token = (await params).token
    const url = `${SITE_URL}/api/review/${encodeURIComponent(token)}/guest?as=${signGuestReturn(link.id, guest.id)}`
    const project = await getProject(link.org_id, link.project_id)
    // Awaited and checked: the person is waiting for this mail, and a send
    // that failed has to say so rather than leave them watching an inbox.
    const sent = await sendMail({ to: email, ...guestReturnEmail({ name: guest.name, projectName: project?.name ?? '', url }) })
    if (!sent) {
      return NextResponse.json({ error: 'No hemos podido enviarte el correo. Vuelve a intentarlo en un momento.' }, { status: 502 })
    }
    return NextResponse.json({ sent: true }, { status: 202 })
  }

  return withGuest(NextResponse.json({ guest: { id: guest.id, name: guest.name, email: guest.email } }), link.id, guest.id)
}

/** The link from that mail: the mailbox's owner, back on the review as themselves. */
export async function GET(req: NextRequest, { params }: Params) {
  const { token } = await params
  const review = new URL(`/r/${encodeURIComponent(token)}`, req.url)
  const link = await getLinkByToken(token)
  if (!link) return NextResponse.redirect(review, 303)

  const id = readGuestReturn(link.id, req.nextUrl.searchParams.get('as') ?? '')
  const guest = id ? await getGuest(link.org_id, link.id, id) : null
  // A stale or altered link lands on the form, which is the way to ask again.
  if (!guest) return NextResponse.redirect(review, 303)

  await touchGuest(link.org_id, guest.id)
  return withGuest(NextResponse.redirect(review, 303), link.id, guest.id)
}

function withGuest(res: NextResponse, linkId: string, guestId: string): NextResponse {
  res.cookies.set(guestCookie(linkId), guestId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    // The cookie cannot outlive the link it belongs to.
    maxAge: REVIEW_LINK_EXPIRY_SECONDS,
  })
  return res
}

/** "That is not me": forget the guest, keep the link. */
export async function DELETE(_req: NextRequest, { params }: Params) {
  const link = await getLinkByToken((await params).token)
  if (!link) return NextResponse.json({ error: 'This link is no longer active' }, { status: 404 })

  const res = NextResponse.json({ ok: true })
  res.cookies.set(guestCookie(link.id), '', { path: '/', maxAge: 0 })
  return res
}
