import { describe, it, expect } from 'bun:test'
import { documentSigners, personName } from 'config/document-signers'

/**
 * Who signs a printed document (owner, 2026-12-07): „Съставил" on what we issue is the person who created it, by the
 * name they carry now, unless an import carried in the name it was made under elsewhere; on a supplier's bill, which
 * we receive, „Получател" is the person who entered it. The print, the e-mail, the companions and the screen all read
 * this one rule (`config/document-signers`). Invented names.
 */

describe('documentSigners', () => {
  it('an outgoing document is prepared by its creator, by the name given', () => {
    expect(documentSigners({ direction: 'outgoing' }, 'Елена Петрова')).toEqual({ preparedBy: 'Елена Петрова', receivedBy: '' })
    // Any document we issue: an invoice, a note, a proforma, a cash sale. None of them names a receiver.
    expect(documentSigners({}, 'Елена Петрова')).toEqual({ preparedBy: 'Елена Петрова', receivedBy: '' })
  })

  it('an imported name is kept: it is who made the document where it was made', () => {
    expect(documentSigners({ direction: 'outgoing', preparedBy: 'Петър Димитров' }, 'Елена Петрова')).toEqual({ preparedBy: 'Петър Димитров', receivedBy: '' })
  })

  it('with no creator to name, the imported text, or nothing', () => {
    expect(documentSigners({ direction: 'outgoing', preparedBy: 'Петър Димитров' }, '')).toEqual({ preparedBy: 'Петър Димитров', receivedBy: '' })
    expect(documentSigners({ direction: 'outgoing' }, '')).toEqual({ preparedBy: '', receivedBy: '' })
    expect(documentSigners({ direction: 'outgoing' }, undefined)).toEqual({ preparedBy: '', receivedBy: '' })
    expect(documentSigners(null, undefined)).toEqual({ preparedBy: '', receivedBy: '' })
  })

  it('a supplier bill is received by its creator, and prepared by whoever the supplier says', () => {
    expect(documentSigners({ direction: 'incoming' }, 'Елена Петрова')).toEqual({ preparedBy: '', receivedBy: 'Елена Петрова' })
    expect(documentSigners({ direction: 'incoming', preparedBy: 'Петър Димитров' }, 'Елена Петрова')).toEqual({ preparedBy: 'Петър Димитров', receivedBy: 'Елена Петрова' })
    expect(documentSigners({ direction: 'incoming' }, '')).toEqual({ preparedBy: '', receivedBy: '' })
  })

  it('blank text names nobody, and what is not text is no name', () => {
    expect(documentSigners({ direction: 'outgoing', preparedBy: '   ' }, '  Елена Петрова ')).toEqual({ preparedBy: 'Елена Петрова', receivedBy: '' })
    expect(documentSigners({ direction: 'outgoing', preparedBy: 42 }, { name: 'x' })).toEqual({ preparedBy: '', receivedBy: '' })
  })
})

describe('personName', () => {
  it('first and last name, as the person carries them', () => {
    expect(personName({ firstName: 'Елена', lastName: 'Петрова' })).toBe('Елена Петрова')
    expect(personName({ firstName: ' Елена ', lastName: '' })).toBe('Елена')
    expect(personName({ lastName: 'Петрова' })).toBe('Петрова')
    expect(personName({})).toBe('')
    expect(personName(null)).toBe('')
  })
})
