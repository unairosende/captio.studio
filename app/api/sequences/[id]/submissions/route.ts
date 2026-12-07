import { NextResponse, type NextRequest } from 'next/server'

import { requireActor } from '@/lib/auth/actor'
import { authErrorResponse } from '@/lib/auth/session'
import { getProject } from '@/lib/db/projects'
import { getSequenceSummary } from '@/lib/db/sequences'
import { submitReview } from '@/lib/db/submissions'
import { notifySubmission } from '@/lib/review/notify'

/**
 * «Enviar revisión»: a client saying they have finished with a sequence.
 *
 * Open to guests, and only to them — the team has nobody to send a review to.
 * What they corrected and commented is already saved; this records the moment,
 * and tells the team once, unless nothing has changed since the last time.
 */

interface Params {
  params: Promise<{ id: string }>
}

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params
  let actor
  try {
    actor = await requireActor(req, id)
  } catch (err) {
    return authErrorResponse(err)
  }
  if (actor.kind !== 'guest') {
    return NextResponse.json({ error: 'Only a client sends a review' }, { status: 403 })
  }

  const sent = await submitReview(actor.orgId, { linkId: actor.linkId, guestId: actor.guestId, sequenceId: id })

  // Awaited, like the comment notices: work left running after the response may not happen.
  if (!sent.repeat) {
    const sequence = await getSequenceSummary(actor.orgId, id)
    if (sequence) {
      const project = await getProject(actor.orgId, sequence.project_id)
      await notifySubmission({
        actor,
        sequence: { id: sequence.id, name: sequence.name },
        projectName: project?.name ?? '',
        proposals: sent.proposals,
        comments: sent.comments,
      })
    }
  }

  return NextResponse.json({ at: sent.at, repeat: sent.repeat, proposals: sent.proposals, comments: sent.comments })
}
