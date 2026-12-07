import { readCues } from './subtitles/data.ts'
import { readSettings } from './subtitles/settings.ts'

/**
 * What only a sequence's administrator does, and who that is.
 *
 * The whole team writes, comments, transcribes, translates — adding a language
 * by translating into it included — and exports. Everything that undoes or
 * hands out the team's work belongs to one person: deleting the sequence,
 * renaming it, dropping a language, changing its original language or its
 * properties, moving it to another project, restoring an old version, sending
 * it to the client and settling the client's proposals. That person is its
 * maker until they hand it over (sequences.admin_id); the organisation's
 * owners and admins can do all of it on every sequence, so none is stranded
 * when somebody leaves.
 *
 * Pure, so the rule is one place both the routes and the editor read.
 */

const ORG_ADMIN = new Set(['owner', 'admin'])

export function canAdminSequence(who: { userId: string; role: string }, adminId: string | null): boolean {
  return ORG_ADMIN.has(who.role) || (adminId !== null && adminId === who.userId)
}

/**
 * What a control the reader may not use says, and what the server answers:
 * whom to ask, by name.
 */
export function onlyTheAdmin(adminName: string | null | undefined, what: string): string {
  return adminName
    ? `Solo ${adminName}, que administra esta secuencia, puede ${what}.`
    : `Solo los administradores del equipo pueden ${what}.`
}

/** 'Auto-detect' and nothing are the same answer: no language chosen yet. */
const chosen = (lang: string | null | undefined): string | null => (lang && lang !== 'Auto-detect' ? lang : null)

/** The properties a person sets, not the portal video a sequence was opened from. */
const props = (settings: unknown) => {
  const { outputMode, maxLines, maxChars, sdh } = readSettings(settings)
  return `${outputMode}|${maxLines}|${maxChars}|${sdh}`
}

/** What is stored, as far as the check needs it: never the cues themselves. */
export interface SequenceState {
  name: string
  project_id: string
  source_lang: string | null
  target_langs: string[]
  fps: string | number
  /** `data.settings`, as stored. */
  settings: unknown
  /** The languages `data.translations` holds. */
  langs: string[]
}

export interface SequencePatch {
  name?: string
  projectId?: string
  sourceLang?: string
  targetLangs?: string[]
  fps?: number
  data?: unknown
  restore?: boolean
  adminId?: string
}

/**
 * What in a save only the administrator may do, said as the end of «Solo X
 * puede …»; null when everything in it is anybody's.
 *
 * Compared with what is stored rather than read off the request: the editor's
 * autosave sends the name and the languages every time, and a member's text
 * must never fail to save because it travelled with values nobody changed.
 * Choosing the original language for the first time is filling it in, not
 * changing it.
 */
export function adminOnlyChange(current: SequenceState, patch: SequencePatch): string | null {
  if (patch.restore) return 'restaurar una versión'
  if (patch.adminId !== undefined) return 'pasar la administración'
  if (patch.name !== undefined && patch.name !== current.name) return 'cambiar el nombre'
  if (patch.projectId !== undefined && patch.projectId !== current.project_id) return 'moverla a otro proyecto'
  if (patch.fps !== undefined && patch.fps !== Number(current.fps)) return 'cambiar los fotogramas'

  const was = chosen(current.source_lang)
  if (patch.sourceLang !== undefined && was && chosen(patch.sourceLang) !== was) return 'cambiar el idioma original'

  if (patch.targetLangs && current.target_langs.some(l => !patch.targetLangs!.includes(l))) return 'quitar un idioma'
  if (patch.data !== undefined) {
    const now = readCues(patch.data).translations
    if (current.langs.some(l => !Object.hasOwn(now, l))) return 'quitar un idioma'
  }

  const sent = patch.data as { settings?: unknown } | null | undefined
  if (sent?.settings !== undefined && props(sent.settings) !== props(current.settings)) return 'cambiar las propiedades'

  return null
}
