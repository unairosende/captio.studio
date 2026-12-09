import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MAX_PORTAL_TEXT, portalConfig, portalOrigin, readPortalReply, readPortalSend } from '../../lib/portalSend.ts'

const project = '3f0c8e2a-1b2c-4d5e-8f90-a1b2c3d4e5f6'
const file = '1f9d3787-0b8e-4141-aae4-2930f818fbf9'
const texto = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHola\n'

describe('«Enviar al portal»', () => {
  it('takes a video, a language code and a WebVTT file', () => {
    assert.deepEqual(readPortalSend({ project, file, idioma: 'PT-BR', texto, nombre: ' Spot ' }),
      { project, file, idioma: 'pt-br', texto, nombre: 'Spot', etiqueta: null, sequence: null })
    assert.equal(readPortalSend({ project, file, idioma: 'es', texto, sequence: project })?.sequence, project)
    // A code typed by hand for a language captio cannot name: Flemish.
    assert.equal(readPortalSend({ project, file, idioma: 'nl-BE', texto })?.idioma, 'nl-be')
    // …under the name of its tab, in the portal's size
    assert.equal(readPortalSend({ project, file, idioma: 'vla', texto, etiqueta: '  Vlaams\n ' })?.etiqueta, 'Vlaams')
    assert.equal(readPortalSend({ project, file, idioma: 'vla', texto, etiqueta: 'x'.repeat(60) })?.etiqueta?.length, 40)
    assert.equal(readPortalSend({ project, file, idioma: 'vla', texto, etiqueta: '   ' })?.etiqueta, null)
  })

  it('refuses anything the portal could not file under a video and a language', () => {
    assert.equal(readPortalSend({ project, file: 'x', idioma: 'es', texto }), null)
    assert.equal(readPortalSend({ project, file, idioma: 'Spanish', texto }), null)
    assert.equal(readPortalSend({ project, file, idioma: 'vlaams', texto }), null)
    assert.equal(readPortalSend({ project, file, idioma: 'es', texto: '1\n00:00:01,000 --> 00:00:02,000\nHola' }), null)
    assert.equal(readPortalSend({ project, file, idioma: 'es', texto: 'WEBVTT\n' + 'x'.repeat(MAX_PORTAL_TEXT) }), null)
    assert.equal(readPortalSend(null), null)
  })

  it('passes on whether the client sees it, and a link only into the portal', () => {
    const api = 'https://portal.example/api/frameio'
    assert.deepEqual(readPortalReply({ ok: true, publicado: false, url: 'https://portal.example/p/1#v' }, api),
      { publicado: false, url: 'https://portal.example/p/1#v' })
    assert.deepEqual(readPortalReply({ url: 'https://evil.example/p' }, api), { publicado: null, url: null })
    // A look-alike host is not the portal.
    assert.equal(readPortalReply({ url: 'https://portal.example.evil.example/p' }, api).url, null)
    assert.deepEqual(readPortalReply(null, api), { publicado: null, url: null })
  })

  it('is off unless the portal, its key and its organisation are all set', () => {
    const env = { PORTAL_SUBTITLES_URL: 'https://portal.example/api/frameio', PORTAL_KEY: 'k'.repeat(32), PORTAL_ORG_ID: 'org' }
    assert.deepEqual(portalConfig(env), { url: env.PORTAL_SUBTITLES_URL, key: env.PORTAL_KEY, orgId: 'org' })
    assert.equal(portalConfig({ ...env, PORTAL_KEY: 'short' }), null)
    assert.equal(portalConfig({ ...env, PORTAL_ORG_ID: '' }), null)
    // The key travels with the request: never over plain http, except to a portal on this machine.
    assert.equal(portalConfig({ ...env, PORTAL_SUBTITLES_URL: 'http://portal.example/api/frameio' }), null)
    assert.ok(portalConfig({ ...env, PORTAL_SUBTITLES_URL: 'http://localhost:3001/api/frameio' }))
  })

  it('opens the portal to pick a video only for its own organisation', () => {
    const env = { PORTAL_SUBTITLES_URL: 'https://portal.example/api/frameio', PORTAL_KEY: 'k'.repeat(32), PORTAL_ORG_ID: 'org' }
    assert.equal(portalOrigin('org', env), 'https://portal.example')
    assert.equal(portalOrigin('another-org', env), null)
    assert.equal(portalOrigin('org', { ...env, PORTAL_KEY: '' }), null)
    // https:// alone passes portalConfig's check but names no host.
    assert.equal(portalOrigin('org', { ...env, PORTAL_SUBTITLES_URL: 'https://' }), null)
  })
})
