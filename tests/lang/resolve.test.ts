import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { langLabel, resolveLanguage, shortLang } from '../../lib/lang.ts'

describe('a language as somebody types it', () => {
  it('finds it by its Spanish name, accents and capitals aside', () => {
    assert.deepEqual(resolveLanguage('euskera'), { name: 'Basque', code: 'eu' })
    assert.deepEqual(resolveLanguage('Gallego'), { name: 'Galician', code: 'gl' })
    assert.deepEqual(resolveLanguage('CATALAN'), { name: 'Catalan', code: 'ca' })
    assert.deepEqual(resolveLanguage('árabe'), { name: 'Arabic', code: 'ar' })
  })

  it('finds it by its English name, an alias, or its code', () => {
    assert.deepEqual(resolveLanguage('Swedish'), { name: 'Swedish', code: 'sv' })
    assert.deepEqual(resolveLanguage('castellano'), { name: 'Spanish', code: 'es' })
    assert.deepEqual(resolveLanguage(' fr '), { name: 'French', code: 'fr' })
  })

  it('reads the three-letter codes a transcriber may report', () => {
    assert.deepEqual(resolveLanguage('spa'), { name: 'Spanish', code: 'es' })
    assert.deepEqual(resolveLanguage('eng'), { name: 'English', code: 'en' })
    assert.deepEqual(resolveLanguage('cat'), { name: 'Catalan', code: 'ca' })
    assert.equal(resolveLanguage('xyz'), null)
  })

  it('keeps the name a language was already saved with', () => {
    assert.deepEqual(resolveLanguage('chino'), { name: 'Chinese (Simplified)', code: 'zh' })
  })

  it('gives up on what is not a language', () => {
    assert.equal(resolveLanguage('klingon'), null)
    assert.equal(resolveLanguage(''), null)
  })

  it('is said in Spanish, and Spanish is castellano', () => {
    assert.equal(langLabel('English'), 'Inglés')
    assert.equal(langLabel('Spanish'), 'Castellano')
    assert.equal(langLabel('Catalan'), 'Catalán')
    assert.equal(langLabel('Basque'), 'Euskera')
    assert.equal(langLabel('Auto-detect'), 'Detectar automáticamente')
    assert.equal(langLabel('Klingon'), 'Klingon')
  })

  it('gets the right code where the first two letters would lie', () => {
    // Galician is GL; GA is Irish.
    assert.equal(shortLang('Galician'), 'GL')
  })
})
