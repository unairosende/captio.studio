import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { adminOnlyChange, canAdminSequence, type SequenceState } from '../../lib/sequence-admin.ts'

const stored: SequenceState = {
  name: 'Bobina 1',
  project_id: 'p1',
  source_lang: 'English',
  target_langs: ['Spanish', 'French'],
  fps: '25.000',
  settings: { outputMode: 'horizontal', maxLines: 2, maxChars: null, sdh: false },
  langs: ['Spanish', 'French'],
}

const data = (translations: Record<string, unknown[]>, settings: unknown = stored.settings) => ({
  subtitles: [],
  translations,
  settings,
})

/** What the editor's autosave sends when somebody only typed. */
const autosave = {
  name: 'Bobina 1',
  sourceLang: 'English',
  targetLangs: ['Spanish', 'French'],
  data: data({ Spanish: [], French: [] }),
}

describe('who administers a sequence', () => {
  it('is its administrator, and the organisation’s owners and admins', () => {
    assert.equal(canAdminSequence({ userId: 'ana', role: 'member' }, 'ana'), true)
    assert.equal(canAdminSequence({ userId: 'bea', role: 'member' }, 'ana'), false)
    assert.equal(canAdminSequence({ userId: 'bea', role: 'admin' }, 'ana'), true)
    assert.equal(canAdminSequence({ userId: 'bea', role: 'owner' }, 'ana'), true)
  })

  it('is nobody below an admin when the sequence has none', () => {
    assert.equal(canAdminSequence({ userId: 'bea', role: 'member' }, null), false)
    assert.equal(canAdminSequence({ userId: 'bea', role: 'admin' }, null), true)
  })
})

describe('what in a save only the administrator may do', () => {
  it('lets text through, with the name and languages the autosave always carries', () => {
    assert.equal(adminOnlyChange(stored, autosave), null)
  })

  it('lets anybody add a language by translating into it', () => {
    const added = { ...autosave, targetLangs: ['Spanish', 'French', 'German'], data: data({ Spanish: [], French: [], German: [] }) }
    assert.equal(adminOnlyChange(stored, added), null)
  })

  it('lets anybody choose the original language the first time', () => {
    assert.equal(adminOnlyChange({ ...stored, source_lang: null }, { ...autosave, sourceLang: 'Spanish' }), null)
    assert.equal(adminOnlyChange({ ...stored, source_lang: 'Auto-detect' }, { ...autosave, sourceLang: 'Spanish' }), null)
  })

  it('ignores the portal video, which opening from the portal sets', () => {
    const portal = { ...autosave, data: data({ Spanish: [], French: [] }, { ...(stored.settings as object), portal: { project: 'x' } }) }
    assert.equal(adminOnlyChange(stored, portal), null)
  })

  it('keeps renaming, moving, dropping a language and properties back', () => {
    assert.equal(adminOnlyChange(stored, { ...autosave, name: 'Bobina 2' }), 'cambiar el nombre')
    assert.equal(adminOnlyChange(stored, { ...autosave, projectId: 'p2' }), 'moverla a otro proyecto')
    assert.equal(adminOnlyChange(stored, { ...autosave, sourceLang: 'German' }), 'cambiar el idioma original')
    assert.equal(adminOnlyChange(stored, { ...autosave, targetLangs: ['Spanish'] }), 'quitar un idioma')
    assert.equal(
      adminOnlyChange(stored, { ...autosave, data: data({ Spanish: [] }) }),
      'quitar un idioma',
      'a language gone from the cues is gone, whatever targetLangs says',
    )
    assert.equal(
      adminOnlyChange(stored, { ...autosave, data: data({ Spanish: [], French: [] }, { maxLines: 1 }) }),
      'cambiar las propiedades',
    )
  })

  it('keeps restoring and handing over back', () => {
    assert.equal(adminOnlyChange(stored, { restore: true, data: data({}) }), 'restaurar una versión')
    assert.equal(adminOnlyChange(stored, { adminId: 'bea' }), 'pasar la administración')
  })
})
