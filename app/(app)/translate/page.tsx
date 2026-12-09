import { redirect } from 'next/navigation'

import { requireOrgContext, requireUser } from '@/lib/auth/session'
import { getClient } from '@/lib/db/clients'
import { getOrgGlossary } from '@/lib/db/org-glossary'
import { getOrganization, listMembers } from '@/lib/db/organizations'
import { listComments } from '@/lib/db/comments'
import { listProposals } from '@/lib/db/suggestions'
import { listCueAuthors } from '@/lib/db/authors'
import { getProject } from '@/lib/db/projects'
import { getSequence } from '@/lib/db/sequences'
import { getEntitlement } from '@/lib/entitlement'
import { sequencePlayback } from '@/lib/storage/playback'
import { inOrder, readCues } from '@/lib/subtitles/data'
import { readSettings } from '@/lib/subtitles/settings'
import { portalOrigin } from '@/lib/portalSend'

import TranslateClient from './TranslateClient'

/**
 * The editor.
 *
 * No auth check of its own: app/(app)/layout.tsx already refuses anyone without
 * a session and an organisation. Repeating it here is how the two drift apart
 * and one of them ends up wrong — which is exactly what the old Supabase check
 * did once the layout landed: it sent people holding a valid session back to
 * the login page.
 *
 * It does insist on a project. A sequence has to be created somewhere, and an
 * editor that cannot say where it would save is a form with no destination;
 * anybody arriving without one goes to the dashboard to pick.
 */

interface Props {
  searchParams: Promise<{ project?: string; sequence?: string }>
}

export default async function TranslatePage({ searchParams }: Props) {
  const [{ orgId, userId, role }, user, params] = await Promise.all([
    requireOrgContext(),
    requireUser(),
    searchParams,
  ])

  // A sequence names its own project, so the parameter is only needed when
  // starting a new one — and the sequence's own id wins, because a mismatched
  // pair in a hand-edited URL should not decide where the next save lands.
  const sequence = params.sequence ? await getSequence(orgId, params.sequence) : null
  const projectId = sequence?.project_id ?? params.project

  if (!projectId) redirect('/dashboard')

  // Read here rather than from the browser: this page is already a server
  // component doing a round trip, so the editor can render knowing what is left
  // instead of finding out from the first request that gets refused.
  //
  // Not the gate itself. The gate lives in the API routes, because a limit
  // enforced by the page that draws the button is not a limit.
  const [project, entitlement, comments, proposals, authors, playback, org, orgGlossary, members] = await Promise.all([
    getProject(orgId, projectId),
    getEntitlement(orgId),
    sequence ? listComments(orgId, sequence.id) : Promise.resolve([]),
    sequence ? listProposals(orgId, sequence.id) : Promise.resolve([]),
    sequence ? listCueAuthors(orgId, sequence.id) : Promise.resolve([]),
    sequence ? sequencePlayback(orgId, sequence.id) : Promise.resolve(null),
    getOrganization(orgId),
    getOrgGlossary(orgId),
    listMembers(orgId),
  ])

  // Scoped by organisation, so an id belonging to somebody else is simply not
  // found — and lands in the same place as one that never existed.
  if (!project) redirect('/dashboard')

  // Its own round trip, after the project: which client is only known once the
  // project row is read.
  const client = project.client_id ? await getClient(orgId, project.client_id) : null
  const cues = readCues(sequence?.data)

  return (
    <TranslateClient
      user={{ id: userId, email: user.email, name: user.name, role }}
      entitlement={entitlement}
      members={members.map(m => ({ id: m.user_id, name: m.name || m.email }))}
      portal={portalOrigin(orgId)}
      project={{
        id: project.id,
        name: project.name,
        glossary: project.glossary,
        client: client && { id: client.id, name: client.name, glossary: client.glossary },
        org: { name: org?.name ?? 'la organización', glossary: orgGlossary },
      }}
      sequence={
        sequence && {
          id: sequence.id,
          name: sequence.name,
          version: sequence.version,
          subtitles: cues.subtitles,
          translations: inOrder(cues.translations, sequence.target_langs),
          settings: readSettings((sequence.data as { settings?: unknown } | null)?.settings),
          srcLang: sequence.source_lang,
          admin: { id: sequence.admin_id, name: sequence.admin_name ?? null },
          comments,
          proposals,
          authors,
          playback,
        }
      }
    />
  )
}
