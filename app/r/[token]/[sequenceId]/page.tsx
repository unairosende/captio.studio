import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { notFound, redirect } from 'next/navigation'

import DeadLink from '@/components/review/DeadLink'
import ReviewClient from '@/components/review/ReviewClient'
import { guestCookie, resolveGuest, resolveLink } from '@/lib/auth/actor'
import { PORTAL_FRAME_EXPIRY_SECONDS } from '@/lib/auth/expiry'
import { signGuestReturn } from '@/lib/auth/guest-return'
import { readPortalGuest } from '@/lib/auth/portal-guest'
import { listComments } from '@/lib/db/comments'
import { getProject } from '@/lib/db/projects'
import { registerGuest, sequenceInLink, touchGuest } from '@/lib/db/review-links'
import { getSequence, listVersions } from '@/lib/db/sequences'
import { reviewState } from '@/lib/db/submissions'
import { sequencePlayback } from '@/lib/storage/playback'
import { listSuggestions } from '@/lib/db/suggestions'
import { readCues } from '@/lib/subtitles/data'

/**
 * One sequence, as the client sees it.
 *
 * The link decides the organisation and the project; the URL names a sequence,
 * which has to be inside that project — and be the link's own, for a link made
 * for one sequence — or it is not found, the same answer as for a sequence
 * that never existed. Everything the view needs is read here,
 * on the server, and the token goes down to the browser only so that it can
 * come back in a header on every request the view makes.
 *
 * Opened inside Keweke's portal, the URL also says who the client is, signed by
 * the portal (lib/auth/portal-guest.ts): no form, and since the frame keeps no
 * cookie, a signed guest token goes down to come back in a header too.
 */

export const metadata: Metadata = { title: 'Revisión de subtítulos · Captio' }

interface Props {
  params: Promise<{ token: string; sequenceId: string }>
  searchParams: Promise<{ cue?: string; portal?: string }>
}

export default async function GuestReviewPage({ params, searchParams }: Props) {
  const [{ token, sequenceId }, { cue, portal }] = await Promise.all([params, searchParams])

  const link = await resolveLink(token)
  if (!link) return <DeadLink />
  if (!(await sequenceInLink(link, sequenceId))) notFound()

  // The portal has already checked who this is: the address is theirs, so the
  // guest it signs on the link is handed over rather than mailed.
  const vouched = readPortalGuest(portal, link)
  const guest = vouched
    ? (await registerGuest(link.org_id, link.id, vouched)).guest
    : await resolveGuest(link, (await cookies()).get(guestCookie(link.id))?.value)
  if (!guest) redirect(`/r/${token}`)

  // The playback URL is signed here too, against the organisation the link
  // resolved to: a guest gets the picture without any route of their own for it.
  const [sequence, project, comments, versions, playback, suggestions, review] = await Promise.all([
    getSequence(link.org_id, sequenceId),
    getProject(link.org_id, link.project_id),
    listComments(link.org_id, sequenceId),
    listVersions(link.org_id, sequenceId, { numberedOnly: true }),
    sequencePlayback(link.org_id, sequenceId),
    listSuggestions(link.org_id, sequenceId),
    reviewState(link.org_id, sequenceId, guest.id),
    touchGuest(link.org_id, guest.id),
  ])
  if (!sequence || !project) notFound()

  const focus = Number(cue)

  return (
    <ReviewClient
      // Remounted when the server hands over a newer version — after a reload
      // on conflict — so the screen never keeps stale words over fresh data.
      key={sequence.version}
      token={token}
      self={{ guestId: guest.id, name: guest.name }}
      guestToken={vouched ? signGuestReturn(link.id, guest.id, undefined, PORTAL_FRAME_EXPIRY_SECONDS) : undefined}
      canEdit={link.can_edit}
      sent={review.changed ? null : review.last}
      canRestore={false}
      // A link to one sequence has no project page to go back to.
      back={link.sequence_id ? undefined : `/r/${token}`}
      project={{ name: project.name }}
      sequence={{
        id: sequence.id,
        name: sequence.name,
        version: sequence.version,
        sourceLang: sequence.source_lang,
        targetLangs: sequence.target_langs,
        ...readCues(sequence.data),
      }}
      comments={comments}
      versions={versions}
      suggestions={suggestions}
      playback={playback}
      focusCue={Number.isInteger(focus) && focus > 0 ? focus : undefined}
    />
  )
}
