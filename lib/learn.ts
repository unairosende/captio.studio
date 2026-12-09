import { extractTerms } from './ai/learn.ts'
import { getClient } from './db/clients.ts'
import { getOrgGlossary } from './db/org-glossary.ts'
import { addLearned, getLearned, getProject } from './db/projects.ts'
import type { SequenceCues } from './subtitles/data.ts'
import { mergeGlossaries } from './subtitles/glossary.ts'
import { correctionsIn, learnedGlossary, spellingsLearned, type LearnedTerm } from './subtitles/learned.ts'

/** Languages one save may send to the model: a save is one person's work, not a sweep. */
const MAX_LANGS = 4

const fold = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * What a project learns from one save, run after the editor has its answer.
 *
 * Names put right in the transcription are filed at once; corrections to a
 * translation go to the model to find the terms in them. Nothing the typed
 * glossaries already govern — the project's, its client's, the organisation's
 * — is learned: it would be overruled anyway. A save that corrected nothing
 * costs two string comparisons and no query.
 *
 * Never throws: whatever fails, the save it learns from has already succeeded.
 */
export async function learnFromSave(orgId: string, projectId: string, before: SequenceCues, after: SequenceCues): Promise<void> {
  try {
    const corrections = correctionsIn(before, after)
    if (!corrections.length && !spellingsLearned(before, after).length) return

    const project = await getProject(orgId, projectId)
    if (!project) return
    const [client, orgGlossary, learned] = await Promise.all([
      project.client_id ? getClient(orgId, project.client_id) : null,
      getOrgGlossary(orgId),
      getLearned(orgId, projectId),
    ])
    const typed = mergeGlossaries(project.glossary, client?.glossary, orgGlossary)
    const named = new Set(typed.map(e => fold(e.term)))

    const fresh: Omit<LearnedTerm, 'at'>[] = spellingsLearned(before, after, [...typed, ...learnedGlossary(learned)])
    // At once, not in turn: the function's lifetime bounds this, not each call.
    const langs = [...new Set(corrections.map(c => c.lang))].slice(0, MAX_LANGS)
    const found = await Promise.all(langs.map(lang => extractTerms(lang, corrections.filter(c => c.lang === lang))))
    langs.forEach((lang, i) => {
      for (const t of found[i]) if (!named.has(fold(t.term))) fresh.push({ ...t, lang })
    })
    await addLearned(orgId, projectId, fresh)
  } catch (err) {
    console.error('learning from a save failed', err)
  }
}
