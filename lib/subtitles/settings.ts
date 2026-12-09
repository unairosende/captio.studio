import { qcForMode, type OutputMode } from './layout.ts'
import type { QcConfig } from './types.ts'

/**
 * What a sequence is made to, fixed when it is created and changeable later:
 * the shape of the screen it is read on, how many lines a subtitle may take
 * and how long each may be, and whether it is for viewers who cannot hear.
 *
 * Stored in `sequences.data.settings`, beside the cues, so a version and a
 * duplicate carry the settings their cues were cut to. The original's
 * language is the one property with a column of its own (`source_lang`),
 * because it was there first.
 */
export interface SequenceSettings {
  outputMode: OutputMode
  maxLines: 1 | 2
  /** Characters per line; null takes the orientation's own (42 or 32). */
  maxChars: number | null
  /** For the deaf and hard of hearing: sounds in the transcription, and who speaks. */
  sdh: boolean
  /**
   * The video in Keweke's client portal this sequence was opened from, when it
   * was: where «Enviar al portal» sends its subtitles. Not a property of the
   * cues, but kept beside them so it lasts as long as the sequence does and is
   * there whenever it is opened again.
   */
  portal?: PortalVideo
}

/** A video in the portal: its project there, its exact version in Frame.io, and its name, to show where things go. */
export interface PortalVideo {
  project: string
  file: string
  name: string
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A portal video from stored jsonb or a request body, or undefined when it is not one. */
export function readPortalVideo(raw: unknown): PortalVideo | undefined {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return typeof v.project === 'string' && UUID.test(v.project) && typeof v.file === 'string' && UUID.test(v.file)
    ? { project: v.project.toLowerCase(), file: v.file.toLowerCase(), name: typeof v.name === 'string' ? v.name.trim().slice(0, 200) : '' }
    : undefined
}

export const DEFAULT_SETTINGS: SequenceSettings = { outputMode: 'horizontal', maxLines: 2, maxChars: null, sdh: false }

/** What a line length may be set to. Shorter is not a subtitle; longer is not read. */
export const LINE_CHARS = { min: 20, max: 60 }

/** From stored jsonb or a request body: checked, never trusted, anything odd back to its default. */
export function readSettings(raw: unknown): SequenceSettings {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const chars = Number(v.maxChars)
  const portal = readPortalVideo(v.portal)
  return {
    outputMode: v.outputMode === 'vertical' ? 'vertical' : 'horizontal',
    maxLines: v.maxLines === 1 ? 1 : 2,
    maxChars: v.maxChars != null && Number.isInteger(chars) && chars >= LINE_CHARS.min && chars <= LINE_CHARS.max ? chars : null,
    sdh: v.sdh === true,
    ...(portal ? { portal } : {}),
  }
}

/** The checks a sequence's own settings call for; every limit downstream reads this. */
export function qcFor(s: Pick<SequenceSettings, 'outputMode' | 'maxLines' | 'maxChars'>): QcConfig {
  const qc = qcForMode(s.outputMode)
  return { ...qc, maxChars: s.maxChars ?? qc.maxChars, maxLines: s.maxLines }
}
