/**
 * The text of a Word document, read in the browser.
 *
 * Transcripts arrive as .docx more often than as anything else, and copying
 * one out of Word first is a step nobody should have to know about. A .docx is
 * a zip with the text in word/document.xml, so this finds that one entry,
 * inflates it with the platform's own DecompressionStream — no library for a
 * format we only ever read one file out of — and keeps the words a reader
 * sees: the runs of text, tabs and line breaks, a line per paragraph. Field
 * codes and tracked deletions sit in other elements and stay out.
 */
export async function docxText(bytes: Uint8Array): Promise<string> {
  const xml = await zipEntry(bytes, 'word/document.xml')
  if (xml === null) throw new Error('No es un documento de Word (.docx).')
  return documentText(xml)
}

/** One entry of a zip, as text; null when the zip does not have it or it is not a zip. */
async function zipEntry(bytes: Uint8Array, name: string): Promise<string | null> {
  if (bytes.length < 22) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const text = new TextDecoder()

  // The directory's end record, from the back: it may be followed by a comment.
  let end = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { end = i; break }
  }
  if (end < 0) return null

  let at = view.getUint32(end + 16, true)
  for (let k = view.getUint16(end + 10, true); k > 0; k--) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return null
    const method = view.getUint16(at + 10, true)
    const size = view.getUint32(at + 20, true)
    const nameLength = view.getUint16(at + 28, true)
    const skip = nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    if (text.decode(bytes.subarray(at + 46, at + 46 + nameLength)) === name) {
      const local = view.getUint32(at + 42, true)
      const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
      const data = bytes.slice(from, from + size)
      if (method === 0) return text.decode(data)
      if (method !== 8) return null
      return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()
    }
    at += 46 + skip
  }
  return null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** The paragraphs of word/document.xml as lines of plain text. */
export function documentText(xml: string): string {
  const piece = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>/g
  return xml
    .split('</w:p>')
    .map(p => [...p.matchAll(piece)].map(m => (m[1] !== undefined ? m[1] : m[0] === '<w:tab/>' ? '\t' : '\n')).join(''))
    .join('\n')
    .replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e: string) =>
      e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? all)
    .trim()
}
