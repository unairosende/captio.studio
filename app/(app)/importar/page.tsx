import { requireOrgContext } from '@/lib/auth/session'
import { listProjects } from '@/lib/db/projects'
import { listAllSequences } from '@/lib/db/sequences'

import ImportarClient from './ImportarClient'

/**
 * Where a video handed over from a Frame.io portal lands: pick the project its
 * sequence goes in, or a sequence already worked on to carry on with.
 *
 * The video itself is in the address's fragment, which never reaches this
 * server — the client reads it (lib/portalImport.ts). No auth check of its own:
 * app/(app)/layout.tsx already refuses anyone without a session and an
 * organisation, as the note in translate/page.tsx explains.
 */
export default async function ImportarPage() {
  const { orgId } = await requireOrgContext()
  const [projects, sequences] = await Promise.all([listProjects(orgId), listAllSequences(orgId)])
  return <ImportarClient projects={projects.map(p => ({ id: p.id, name: p.name }))}
    sequences={sequences.map(q => ({ id: q.id, name: q.name, project_id: q.project_id, updated_at: q.updated_at }))} />
}
