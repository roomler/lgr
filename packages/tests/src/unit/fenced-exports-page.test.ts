import { describe, it, expect } from 'bun:test'
import { introOf, kindWords, leftOutCsv, outcomeOf, progressLines, reasonWords, saysWhy, sizeWords, tallyLines, type FencedLegal } from '../../../web/src/modules/portal/views/settings/fenced-exports'
import { keptCounts } from '../../../web/src/modules/portal/views/settings/kept-cloud'
import { oldCopySent } from '../../../web/src/modules/portal/views/settings/old-copy-card'
import { FOR_A_PERSON, SAID_THOUGH_IN, sideOf, tallyOf } from 'services/biz/move/fenced-judge'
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
    expect(tallyOf(counts)).toEqual({ broughtIn: 5, here: 100, person: 10, notBooked: 2, nobody: 95 })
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
      const reasons = ['deleted_here', 'maybe_deleted_here', 'same_id', 'number_taken', 'sent_again', 'missing_reference', 'booking_failed', 'booked_in_part', 'unique_conflict', 'not_imported_kind', 'deletion', 'file_conflict', 'stock_not_here', 'sale_not_here', 'late_sales', ...SAID_THOUGH_IN]
      expect(reasons.filter(r => !teOf(cat)(`servers.fenced.reason.${r}`))).toEqual([])
      for (const o of ['absent', 'deleted_here', 'same', 'same_id', 'collision']) expect(teOf(cat)(`servers.fenced.onGlobal.${o}`)).toBe(true)
      for (const o of ['partly', 'imported', 'here', 'failed', 'skipped']) expect(teOf(cat)(`servers.fenced.outcome.${o}`)).toBe(true)
    })
  }
})

describe('what was not taken, and its size (#1690)', () => {
  const plain = (n: number) => String(Math.round(n * 10) / 10)
  it('a size is in gigabytes from one up, and never 0 of what is there', () => {
    expect([5.25 * 1024 ** 3, 700 * 1024 ** 2, 12].map(b => sizeWords(b, plain))).toEqual(['5.3 GB', '700 MB', '1 MB'])
  })
  for (const [lang, cat] of Object.entries(CATALOGUES)) {
    it(`${lang}: is said on lgrai.app and on the server`, () => {
      const t = tOf(cat)
      const size = sizeWords(5 * 1024 ** 3, plain)
      const said = [t('servers.fenced.state.tooLarge', { size }), t('servers.fenced.leftOut', { n: '7', size })]
      for (const state of ['no_room', 'sending', 'sent', 'refused'] as const) {
        const [line, left, how, more] = oldCopySent({ state, size: 5 * 1024 ** 3, leftOut: { files: 7, bytes: 5 * 1024 ** 3 } }, t as Parameters<typeof oldCopySent>[1], plain)
        expect([how, more]).toEqual([t('serverStatus.oldCopy.sent.how'), undefined])
        said.push(line!, left!)
      }
      for (const line of said) expect(line).toContain('5 GB')
      expect([...said, t('servers.fenced.tooLarge'), t('servers.fenced.leftOutHow'), t('serverStatus.oldCopy.sent.how'), t('servers.fenced.import.noRoom')].join(' ')).not.toMatch(/undefined|\{|servers?(Status)?\.[a-z]/)
      expect(oldCopySent(null, t as Parameters<typeof oldCopySent>[1], plain)).toEqual([])
    })

    it(`${lang}: the first line says that everything arrived only when every file did`, () => {
      const t = tOf(cat)
      const card = (leftOut: boolean, state?: 'running' | 'done', tooLarge = false) => t(introOf({ tooLarge, import: state ? { state } : null, summary: { leftOut: leftOut ? { files: 1, bytes: 1 } : null } } as Parameters<typeof introOf>[0]))
      const all = [card(false), card(false, 'done'), card(true), card(true, 'done'), card(false, undefined, true)]
      expect(new Set(all).size).toBe(5)
      expect(card(true, 'running')).toBe(card(true))
      const everything = { en: /everything/i, bg: /всичко/i, de: /alles/i, mk: /сè/i }[lang]!
      expect(all.map(s => everything.test(s))).toEqual([true, true, false, false, false])
      expect(all.join(' ')).not.toMatch(/undefined|servers\./)
    })

    it(`${lang}: how far an import is, and its files while they are unpacked`, () => {
      const lines = progressLines({ done: 3400, of: 10147, files: { done: 12, of: 99 } }, tOf(cat), String)
      expect(lines.map(l => l.match(/\d+/g))).toEqual([['3400', '10147'], ['12', '99']])
      expect(lines.join(' ')).not.toMatch(/undefined|\{|servers\./)
      expect(progressLines({ done: 1, of: 2, files: null }, tOf(cat), String)).toHaveLength(1)
      expect(progressLines(null, tOf(cat), String)).toEqual([])
    })

    it(`${lang}: the list of the files that did not fit`, () => {
      const files = [{ path: 'o/docs/a.pdf', size: 5, coll: 'docfiles', name: '=HYPERLINK("x")' }, { path: 'o/files/b;c.pdf', size: 6, coll: 'files' }]
      const p = lang === 'en' ? ',' : ';'
      const [head, first, second, end] = leftOutCsv(files.map((f, i) => ({ ...f, here: !i })), tOf(cat), teOf(cat), lang).split('\r\n')
      expect(head!.startsWith('\uFEFF"')).toBe(true)
      expect(head!.split(p)).toHaveLength(5)
      expect(first!.startsWith(`"'=HYPERLINK(""x"")"${p}`)).toBe(true)
      expect(second).toContain(`${p}"6"${p}"o/files/b;c.pdf"${p}`)
      expect(end).toBe('')
      expect(first!.split(p).at(-1)).not.toBe(second!.split(p).at(-1))
      expect(leftOutCsv(files, tOf(cat), teOf(cat), lang).split('\r\n')[0]!.split(p)).toHaveLength(4)
      expect(head).not.toMatch(/servers\.|common\./)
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

/** The page of an organisation's own server says the same of what it brings in, with words of its own (#1691). */
describe('what a server\'s own page says of the sales it kept', () => {
  for (const [lang, cat] of Object.entries(CATALOGUES)) {
    it(`${lang}: one booked in part is in the books and a person's, and each such reason has words`, () => {
      const reasons = ['booked_in_part', 'number_clash', 'in_doubt', 'return_not_booked', 'late_sales', 'session_not_journaled']
      expect(reasons.filter(r => !teOf(cat)(`serverStatus.kept.reason.${r}`))).toEqual([])
      const said = keptCounts(tallyOf({ imported: 11, 'imported:in_doubt': 1, 'skipped:kept_draft': 20, 'failed:booked_in_part': 1, 'failed:booking_failed': 44 }), tOf(cat))
      expect(said.match(/\d+/g)).toEqual(['11', '22', '44'])
    })
  }
})

describe('the numbers and the lists have one answer (#1694)', () => {
  it('a row the query finds is a person\'s or not booked by the numbers, and no other', () => {
    const reasons = ['', 'already_here', 'number_clash', 'in_doubt', 'return_not_booked', 'session_not_journaled', 'without_file', 'brought_back', 'same_id', 'late_sales', 'made_again', 'made_by_its_sale', 'gone_here_too', 'deletion', 'booked_in_part', 'booking_failed']
    for (const outcome of ['imported', 'skipped', 'failed']) for (const reason of reasons) {
      const found = FOR_A_PERSON.$or.some((q: any) => q.outcome === outcome && (!q.reason || (q.reason.$in ? q.reason.$in.includes(reason) : !q.reason.$nin.includes(reason))))
      expect([outcome, reason, found]).toEqual([outcome, reason, ['person', 'notBooked'].includes(sideOf(outcome, reason))])
    }
  })
})
