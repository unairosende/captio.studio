import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isFrameioUrl, parseStoredImport, readImportHash } from '../../lib/portalImport.ts'

describe('a video handed over from a Frame.io portal', () => {
  it('follows only Frame.io links, over https', () => {
    assert.equal(isFrameioUrl('https://stream-download.frame.io/v1/abc?x=1'), true)
    assert.equal(isFrameioUrl('https://assets.frame.io/abc'), true)
    assert.equal(isFrameioUrl('http://assets.frame.io/abc'), false)
    assert.equal(isFrameioUrl('https://frame.io.evil.example/abc'), false)
    assert.equal(isFrameioUrl('https://evilframe.io/abc'), false)
    assert.equal(isFrameioUrl('javascript:alert(1)'), false)
    assert.equal(isFrameioUrl('no es un enlace'), false)
  })

  it('reads the link and the name from the fragment', () => {
    const link = 'https://stream-download.frame.io/v1/abc?sig=a&b=c'
    const hash = `#importar=${encodeURIComponent(link)}&nombre=${encodeURIComponent('05.Aerials_ES.mp4')}`
    assert.deepEqual(readImportHash(hash), { url: link, name: '05.Aerials_ES.mp4' })
  })

  it('says which portal video it is when the portal does, and ignores ids that are not', () => {
    const project = '3f0c8e2a-1b2c-4d5e-8f90-a1b2c3d4e5f6', file = '1F9D3787-0B8E-4141-AAE4-2930F818FBF9'
    const link = encodeURIComponent('https://assets.frame.io/x')
    assert.deepEqual(readImportHash(`#importar=${link}&nombre=a.mp4&portal=${project}&frameio=${file}`)?.video,
      { project, file: file.toLowerCase(), name: 'a.mp4' })
    assert.equal(readImportHash(`#importar=${link}&portal=${project}&frameio=nope`)?.video, undefined)
    assert.equal(readImportHash(`#importar=${link}&frameio=${file}`)?.video, undefined)
  })

  it('names it when the portal did not, and refuses a link that is not Frame.io', () => {
    assert.equal(readImportHash(`#importar=${encodeURIComponent('https://assets.frame.io/x')}`)?.name, 'Vídeo de Frame.io')
    assert.equal(readImportHash(`#importar=${encodeURIComponent('https://example.com/x.mp4')}&nombre=x`), null)
    assert.equal(readImportHash(''), null)
  })

  it('remembers the sequence picked to carry on with, and only an id', () => {
    const url = 'https://assets.frame.io/x', sequence = '3f0c8e2a-1b2c-4d5e-8f90-a1b2c3d4e5f6'
    assert.equal(parseStoredImport(JSON.stringify({ url, name: 'a.mp4', sequence }))?.sequence, sequence)
    assert.deepEqual(parseStoredImport(JSON.stringify({ url, name: 'a.mp4', sequence: '../x' })), { url, name: 'a.mp4' })
  })
})
