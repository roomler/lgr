import { describe, it, expect } from 'bun:test'
import { kindWords, outcomeOf, reasonWords, saysWhy, tallyLines, type FencedLegal } from '../../../web/src/modules/portal/views/settings/fenced-exports'
import { SAID_THOUGH_IN, tallyOf } from 'services/biz/move/fenced-judge'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

/** What a replaced server's import says of each document (FR-20.84, #1691, #1694), in the four languages. */
const CATALOGUES = { en, bg, de, mk } as Record<string, unknown>
const at = (cat: unknown, key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cat)
const tOf = (cat: unknown) => (key: string, params: Record<string, unknown> = {}) => {
  const msg = at(cat, key)
  return typeof msg === 'string' ? msg.replace(/\{(\w+)\}/g, (_, p: string) => String(params[p])) : key
}
const teOf = (cat: unknown) => (key: string) => typeof at(cat, key) === 'string'
const sale = (imported?: FencedLegal['imported']): FencedLegal => ({ id: '1', onGlobal: 'absent', ...(imported ? { imported } : {}) })

describe('the import\'s numbers (#1694)', () => {
  it('each document is in one of them, whatever its outcome and reason', () => {
    const counts = {
      imported: 3, 'imported:number_clash': 1, 'imported:brought_back': 1, 'imported:without_file': 1, 'imported:already_here': 100, 'imported:session_not_journaled': 1,
      'skipped:deleted_here': 2, 'skipped:not_imported_kind': 4, 'skipped:made_by_its_sale': 50, 'skipped:made_again': 40, 'skipped:gone_here_too': 5, 'skipped:stock_not_here': 1,
      'failed:booking_failed': 2, 'failed:booked_in_part': 1,
    }
    expect(tallyOf(counts)).toEqual({ broughtIn: 6, here: 100, person: 9, notBooked: 2, nobody: 95 })
    expect(tallyOf(null)).toEqual({ broughtIn: 0, here: 0, person: 0, notBooked: 0, nobody: 0 })
  })

  for (const [lang, cat] of Object.entries(CATALOGUES)) {
    it(`${lang}: the four are said apart, and what needs nobody on a line of its own`, () => {
      const lines = tallyLines({ broughtIn: 11, here: 22, person: 33, notBooked: 44, nobody: 55 }, tOf(cat), String)
      expect(lines).toHaveLength(2)
      expect(lines[0].match(/\d+/g)).toEqual(['11', '22', '33', '44'])
      expect(lines[1]).toContain('55')
      expect(lines.join(' ')).not.toMatch(/undefined|\{|servers\./)
      expect(tallyLines({ broughtIn: 1, here: 0, person: 0, notBooked: 0, nobody: 0 }, tOf(cat), String)).toHaveLength(1)
      expect(tallyLines(null, tOf(cat), String)).toEqual([])
    })

    it(`${lang}: every reason a person meets has words`, () => {
      const reasons = ['deleted_here', 'maybe_deleted_here', 'same_id', 'number_taken', 'sent_again', 'missing_reference', 'booking_failed', 'booked_in_part', 'unique_conflict', 'not_imported_kind', 'deletion', 'file_conflict', 'stock_not_here', 'sale_not_here', 'number_clash', ...SAID_THOUGH_IN]
      expect(reasons.filter(r => !teOf(cat)(`servers.fenced.reason.${r}`))).toEqual([])
      for (const o of ['absent', 'deleted_here', 'same', 'same_id', 'collision']) expect(teOf(cat)(`servers.fenced.onGlobal.${o}`)).toBe(true)
      for (const o of ['partly', 'imported', 'here', 'failed', 'skipped']) expect(teOf(cat)(`servers.fenced.outcome.${o}`)).toBe(true)
    })
  }
})

describe('what the table says of one sale', () => {
  it('one whose booking stopped half-way is in the books, never "not booked"', () => {
    expect(outcomeOf(sale({ outcome: 'failed', reason: 'booked_in_part' }))?.key).toBe('partly')
    expect(outcomeOf(sale({ outcome: 'failed', reason: 'booking_failed' }))?.key).toBe('failed')
    expect(outcomeOf(sale({ outcome: 'imported', reason: 'already_here' }))?.key).toBe('here')
    expect(outcomeOf(sale({ outcome: 'imported', reason: 'number_clash' }))?.key).toBe('imported')
    expect(outcomeOf(sale())).toBeNull()
    expect([saysWhy(sale({ outcome: 'imported', reason: 'already_here' })), saysWhy(sale({ outcome: 'imported', reason: 'number_clash' })), saysWhy(sale({ outcome: 'imported' }))]).toEqual([false, true, false])
  })
  it('a reason or a kind of a later version comes as it is', () => {
    expect(reasonWords('something_new', tOf(en), teOf(en))).toBe('something_new')
    expect(kindWords('contacts', tOf(en), teOf(en))).toBe('Contacts')
    expect(kindWords('newkind', tOf(en), teOf(en))).toBe('Other records (newkind)')
  })
})
