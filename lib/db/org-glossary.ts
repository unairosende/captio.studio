import type { GlossaryEntry } from '../ai/prompt.ts'
import { queryOne, requireOrg } from './client.ts'

/**
 * The organisation's own terms, which every project inherits whoever it is for.
 *
 * Empty until somebody writes one: there is no row before that, and no row
 * reads as an empty list rather than as missing.
 */
export async function getOrgGlossary(orgId: string): Promise<GlossaryEntry[]> {
  const row = await queryOne<{ glossary: GlossaryEntry[] }>(
    `select glossary from org_glossaries where org_id = $1`,
    [requireOrg(orgId)],
  )
  return row?.glossary ?? []
}

/**
 * Replace the organisation's glossary, creating its row on first write.
 *
 * No version guard, for the same reason as `updateClient`: a short list edited
 * a field at a time is not worth a conflict dialogue.
 */
export async function setOrgGlossary(orgId: string, glossary: GlossaryEntry[]): Promise<GlossaryEntry[]> {
  const row = await queryOne<{ glossary: GlossaryEntry[] }>(
    `insert into org_glossaries (org_id, glossary)
     values ($1, $2)
     on conflict (org_id) do update set glossary = excluded.glossary
     returning glossary`,
    [requireOrg(orgId), JSON.stringify(glossary)],
  )
  return row?.glossary ?? glossary
}
