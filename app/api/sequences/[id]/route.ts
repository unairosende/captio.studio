import { after, NextResponse, type NextRequest } from 'next/server'

import { notTheAdmin, sequenceAdminRefusal } from '@/lib/auth/sequence-admin'
import { authErrorResponse, requireOrgContext } from '@/lib/auth/session'
import { listCueAuthors } from '@/lib/db/authors'
import { parseAnchorOps } from '@/lib/db/comments'
import { markSequencePaid } from '@/lib/db/billing'
import { attachMedia } from '@/lib/db/media'
import { listProposals } from '@/lib/db/suggestions'
import { ConflictError, getSequence, getSequenceState, setSequenceAdmin, updateSequence } from '@/lib/db/sequences'
import { eraseSequence } from '@/lib/erasure'
import { learnFromSave } from '@/lib/learn'
import { adminOnlyChange, canAdminSequence } from '@/lib/sequence-admin'
import { sequencePlayback } from '@/lib/storage/playback'

/**
 * One sequence: read it, save over it, throw it away.
 *
 * Every query is scoped by organisation, so a sequence belonging to somebody
 * else is not found rather than forbidden. The distinction matters: a 403 would
 * confirm the id exists, turning this route into a way to enumerate other
 * customers' work.
 */

interface Params {
  params: Promise<{ id: string }>
}

export async function GET(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const sequence = await getSequence(ctx.orgId, (await params).id)
  if (!sequence) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })

  // With the upload it plays back, signed here, the client's proposals and who
  // wrote each line: the page that first opened the editor did the same, and
  // switching sequences should lose none of it.
  const [playback, proposals, authors] = await Promise.all([
    sequencePlayback(ctx.orgId, sequence.id),
    listProposals(ctx.orgId, sequence.id),
    listCueAuthors(ctx.orgId, sequence.id),
  ])
  return NextResponse.json({ sequence, playback, proposals, authors })
}

export async function PATCH(req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id } = await params
  const body = await req.json().catch(() => null)

  const patch = {
    name: typeof body?.name === 'string' ? body.name.trim() : undefined,
    sourceLang: typeof body?.sourceLang === 'string' ? body.sourceLang : undefined,
    targetLangs: Array.isArray(body?.targetLangs) ? body.targetLangs : undefined,
    fps: typeof body?.fps === 'number' ? body.fps : undefined,
    data: body?.data,
    // Moving it to another project. The target is verified against the same
    // organisation inside the UPDATE — see lib/db/sequences.ts.
    projectId: typeof body?.projectId === 'string' ? body.projectId : undefined,
  }
  const adminId = typeof body?.adminId === 'string' ? body.adminId : undefined

  // Text is anybody's; the rest of the sequence is its administrator's.
  const current = await getSequenceState(ctx.orgId, id)
  if (!current) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })
  const what = adminOnlyChange(current, { ...patch, restore: body?.restore === true, adminId })
  if (what && !canAdminSequence(ctx, current.admin_id)) return notTheAdmin(current.admin_name, what)

  if (adminId !== undefined && !(await setSequenceAdmin(ctx.orgId, id, adminId))) {
    return NextResponse.json({ error: 'Esa persona no está en el equipo.' }, { status: 400 })
  }

  try {
    const sequence = await updateSequence(
      ctx.orgId,
      id,
      patch,
      {
        // Sent by the editor, which knows which version it opened. Absent means
        // "save regardless" — right for a rename, wrong for cues.
        expectedVersion: typeof body?.version === 'number' ? body.version : undefined,
        // The splits and deletions this save carries, so the comments move with
        // the cues they are about instead of staying on the old numbers.
        anchorOps: parseAnchorOps(body?.anchorOps),
        // Signs the version this save records, so the history says who.
        createdBy: ctx.userId,
        note: typeof body?.note === 'string' ? body.note.trim().slice(0, 200) || null : null,
        restore: body?.restore === true,
        // A whole file loaded over the track: nobody wrote those lines here.
        replaced: body?.replaced === true,
        // What the project learns from the corrections, once the editor has its answer.
        onCues: (was, now, projectId) => after(() => learnFromSave(ctx.orgId, projectId, was, now)),
      },
    )

    if (!sequence) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })
    // Handed over: the editor shows the new name at once.
    if (adminId !== undefined) return NextResponse.json({ sequence: await getSequence(ctx.orgId, id) })

    // Attach the upload this work came from, if the client named one. Two things
    // hang off the link: the sweeper stops treating a real recording as an
    // abandoned one, and the sequence is marked as already paid so translating
    // it does not charge for material the audio was charged for.
    const mediaId = typeof body?.mediaId === 'string' ? body.mediaId : ''
    if (mediaId && sequence && (await attachMedia(ctx.orgId, mediaId, sequence.id))) {
      await markSequencePaid(ctx.orgId, sequence.id)
    }

    // Who wrote each line now, for the initials in the cells.
    const authors = patch.data !== undefined ? await listCueAuthors(ctx.orgId, sequence.id) : undefined
    return NextResponse.json({ sequence, authors })
  } catch (err) {
    if (err instanceof ConflictError) {
      // 409 rather than a silent overwrite. Two people editing the same
      // subtitles is ordinary in a production company, and whoever saves second
      // should be told rather than quietly winning.
      return NextResponse.json(
        { error: err.message, sequence: await getSequence(ctx.orgId, id) },
        { status: 409 },
      )
    }
    throw err
  }
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  let ctx
  try {
    ctx = await requireOrgContext()
  } catch (err) {
    return authErrorResponse(err)
  }

  const { id } = await params
  const refused = await sequenceAdminRefusal(ctx, id, 'borrarla')
  if (refused) return refused

  let gone
  try {
    gone = await eraseSequence(ctx.orgId, id)
  } catch (err) {
    // A file refused to delete; the sequence is left whole so this can be retried.
    console.error(err)
    return NextResponse.json({ error: 'Could not delete the media files; try again' }, { status: 502 })
  }
  if (!gone) return NextResponse.json({ error: 'Sequence not found' }, { status: 404 })

  return NextResponse.json({ ok: true })
}
