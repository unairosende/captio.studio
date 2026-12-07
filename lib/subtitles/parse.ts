import type { Subtitle } from './types.ts'
import { DEFAULT_FPS } from './types.ts'
import { looksLikeTimecode, normalizeTc } from './timecode.ts'

/**
 * Split CSV text into rows of cells, honouring quoted fields.
 *
 * Subtitle text routinely contains commas and quotes, so a naive `split(',')`
 * corrupts real files.
 */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  const RE = /("(?:[^"]|"")*"|[^,\r\n]*)(,|\r?\n|\r|$)/g
  let row: string[] = []
  let first = true

  for (const m of text.matchAll(RE)) {
    if (m[0] === '') break
    let val = m[1]
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/""/g, '"')
    row.push(val.trim())
    if (m[2] !== ',') {
      if (!first || row.some(c => c)) rows.push(row)
      row = []
      first = false
    }
  }
  if (row.length) rows.push(row)
  return rows
}

export function parseSrt(text: string, fps: number = DEFAULT_FPS): Subtitle[] {
  // Windows line ends (Subtitle Edit's default) would leave a \r in every line,
  // counted by the QC as a character: 42 letters flagged as 43/42.
  return text
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n\s*\n/)
    .map(block => {
      const lines = block.trim().split('\n')
      // Found, not assumed on line 2: a VTT cue may have no number above its timings,
      // and its header, notes and styles have no timings at all.
      const at = lines.findIndex(l => l.includes('-->'))
      if (at < 0) return null
      const [from, to] = lines[at].split('-->')
      const start = normalizeTc(from, fps)
      // VTT may follow the end time with cue settings: «00:00:02.000 align:start».
      const end = normalizeTc(to.trim().split(/\s+/)[0], fps)
      // Strip styling tags; they are not round-tripped and break line-length checks.
      const txt = lines.slice(at + 1).join('\n').replace(/<[^>]+>/g, '').trim()
      return txt ? { index: 0, start, end, text: txt } : null
    })
    .filter((s): s is Subtitle => s !== null)
    // Numbered by position, as every cue list here is: a file's own numbers may skip or be missing.
    .map((s, i) => ({ ...s, index: i + 1 }))
}

export function parseCsv(text: string, fps: number = DEFAULT_FPS): Subtitle[] {
  const rows = parseCsvRows(text)
  // A header row is anything whose first cell is not a timecode.
  const from = rows.length && !looksLikeTimecode(String(rows[0][0] ?? '')) ? 1 : 0

  return rows
    .slice(from)
    .map(cols => {
      if (cols.length >= 3 && looksLikeTimecode(String(cols[0]))) {
        const txt = cols.slice(2).join(' ').trim()
        return txt
          ? { index: 0, start: normalizeTc(cols[0], fps), end: normalizeTc(cols[1], fps), text: txt }
          : null
      }
      // Single-column file: plain text, timings filled in later.
      const txt = cols.join(' ').trim()
      return txt ? { index: 0, start: '00:00:00,000', end: '00:00:01,000', text: txt } : null
    })
    .filter((s): s is Subtitle => s !== null)
    .map((s, i) => ({ ...s, index: i + 1 }))
}

export function parseTxt(text: string): Subtitle[] {
  return text
    .trim()
    .split('\n')
    .filter(l => l.trim())
    .map((line, i) => ({
      index: i + 1,
      start: '00:00:00,000',
      end: '00:00:01,000',
      text: line.trim(),
    }))
}

/** What the importer was told the file is, if anything. */
export type ParseHint = 'auto' | 'srt' | 'csv' | 'txt'

/**
 * What text with no file name to go by is: subtitles when it has timings, a
 * spreadsheet when its rows start with a timecode, otherwise one cue per line.
 */
function sniff(text: string): ParseHint {
  if (text.includes('-->')) return 'srt'
  const firstCells = text.trim().split('\n', 2).map(line => line.split(',')[0])
  return firstCells.some(looksLikeTimecode) ? 'csv' : 'txt'
}

/**
 * Pick a parser from an explicit hint, falling back to the file extension and,
 * for pasted text with no extension, to what the text looks like.
 */
export function parseContent(
  text: string,
  filename: string,
  hint: ParseHint = 'auto',
  fps: number = DEFAULT_FPS,
): Subtitle[] {
  const ext = filename.includes('.') ? (filename.split('.').pop() ?? '').toLowerCase() : ''
  const mode = hint !== 'auto' ? hint : ext || sniff(text)
  if (mode === 'csv') return parseCsv(text, fps)
  if (mode === 'txt') return parseTxt(text)
  return parseSrt(text, fps)
}

/** Renumber cues from 1, keeping order. Every mutation that adds or removes cues needs this. */
export function renumber(subs: Subtitle[]): Subtitle[] {
  return subs.map((s, i) => ({ ...s, index: i + 1 }))
}
