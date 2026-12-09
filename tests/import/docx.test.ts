import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deflateRawSync } from 'node:zlib'

import { docxText, documentText } from '../../lib/docx.ts'

/**
 * A transcript sent as a Word document, read without Word.
 *
 * Word deflates its entries, so the fixture here is built the same way rather
 * than with the stored zip the exports write.
 */

/** A zip of one deflated entry, laid out the way Word lays out a .docx. */
function docx(xml: string, name = 'word/document.xml'): Uint8Array {
  const data = deflateRawSync(Buffer.from(xml))
  const fileName = Buffer.from(name)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(xml.length, 22)
  local.writeUInt16LE(fileName.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(xml.length, 24)
  central.writeUInt16LE(fileName.length, 28)
  central.writeUInt32LE(0, 42)
  const directoryAt = local.length + fileName.length + data.length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + fileName.length, 12)
  end.writeUInt32LE(directoryAt, 16)
  return new Uint8Array(Buffer.concat([local, fileName, data, central, fileName, end]))
}

const BODY =
  '<w:document><w:body>' +
  '<w:p><w:r><w:t>JUAN:</w:t></w:r><w:r><w:t xml:space="preserve"> Hola &amp; bienvenidos</w:t></w:r></w:p>' +
  '<w:p><w:r><w:instrText>HYPERLINK "x"</w:instrText><w:delText>borrado</w:delText><w:t>Uno</w:t><w:tab/><w:t>dos</w:t><w:br/><w:t>tres</w:t></w:r></w:p>' +
  '</w:body></w:document>'

describe('a Word document as text', () => {
  it('keeps the words a reader sees, a line per paragraph', () => {
    assert.equal(documentText(BODY), 'JUAN: Hola & bienvenidos\nUno\tdos\ntres')
  })

  it('reads the document out of a deflated .docx', async () => {
    assert.equal(await docxText(docx(BODY)), 'JUAN: Hola & bienvenidos\nUno\tdos\ntres')
  })

  it('says so when the file is not a Word document', async () => {
    await assert.rejects(docxText(new TextEncoder().encode('just some text, not a zip')), /Word/)
    await assert.rejects(docxText(docx(BODY, 'xl/workbook.xml')), /Word/)
  })
})
