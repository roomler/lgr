import { describe, expect, it } from 'bun:test'
import { costToSend, importedCost } from '../../../web/src/modules/inventory/composables/useMovementValues'

/** #1536: the movement form says nothing of a cost it was not sent; the server fills it in. Never 0 in its place. */
describe('a cost the role was not sent', () => {
  it('of an imported line: left out, with the document it came from', () => {
    const line = importedCost({ sourceText: 'Гайка' }, 'f1')
    expect(costToSend(line)).toEqual({ importedFrom: { fileId: 'f1', sourceText: 'Гайка' } })
  })
  it('of a stored draft\'s line: left out', () => expect(costToSend({})).toEqual({}))
  it('one it was sent, or typed, is said as it stands, 0 among them', () => {
    expect(costToSend(importedCost({ unitCost: 1.5, sourceText: 'Гайка' }, 'f1'))).toEqual({ unitCost: 1.5 })
    expect(costToSend({ unitCost: 0 })).toEqual({ unitCost: 0 })
  })
})
