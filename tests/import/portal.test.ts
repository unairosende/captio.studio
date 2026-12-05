import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isFrameioUrl, readImportHash } from '../../lib/portalImport.ts'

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

  it('names it when the portal did not, and refuses a link that is not Frame.io', () => {
    assert.equal(readImportHash(`#importar=${encodeURIComponent('https://assets.frame.io/x')}`)?.name, 'Vídeo de Frame.io')
    assert.equal(readImportHash(`#importar=${encodeURIComponent('https://example.com/x.mp4')}&nombre=x`), null)
    assert.equal(readImportHash(''), null)
  })
})
