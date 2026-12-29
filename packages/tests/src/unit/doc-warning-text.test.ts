import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { DIFFERS_WORDS, KIND_KEYS, REFUSED_KEYS, STATE_KEYS, WARNING_KEYS, kindText, notComparedText, reconcileRefusedText, refusedText, warningKey, warningText } from 'ui-shared/composables/docWarningText'
import { expandedDocs, preselectedDocs, shownWarnings } from 'ui-shared/composables/useDocImport'
import { VAT_UNSURE, averageKeptWarning, averageOffWarning, billCurrencyWarning, costJumpBooked, costGivenUpWarning, costJumpWarning, costNotBookedWarning, costNotTakenWarning, costStaysWarning, costTakenBackWarning, currencyWarning, freeLineWarning, misfitWarning, noCostWarning } from 'services/biz/doc-import/line-cost'
import { withoutStockFigures } from 'services/biz/doc-import/cost-view'
import { tillOverlapWarning } from 'services/biz/doc-import/till-overlap'
import { HIDDEN_CONVERSION } from 'services/biz/doc-import/conversion'
import { OWN_UNSURE, PAPER_UNSURE, SUPPLIER_UNSURE } from 'services/biz/doc-import/dedupe'
import { ALREADY_HERE, tillFor } from 'services/biz/doc-import/duplicate-view'
import { DocClaimLostError, DocFileBusyError } from 'services/biz/files/doc-claim'
import { newerStays } from 'services/biz/files/doc-delete.service'
import { TransactionContendedError } from 'services/biz/transaction'
import { HIDDEN } from 'services/biz/files/doc-audit-view'
import { unmatchedPartnerWarning } from 'services/biz/doc-import/supplier-name'

const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
const source = (p: string) => readFileSync(join(PACKAGES, p), 'utf8')

/** The sentences `warnings.push('…')` can write in a file, each `${…}` as a 7, or as what a known one stands for. */
function sentences(file: string): string[] {
  const stands: Array<[RegExp, string]> = [[/direction|expected\}? doc|\bexpected$/, 'incoming'], [/oppSide/, 'into'], [/oppType/, 'receipt']]
  return [...source(`services/src/biz/doc-import/${file}`).matchAll(/(?:(?:[wW]arnings\.push|onRefused\?\.)\(|\bask\('\w+', l,)\s*(?:[\w.]+\s*\?\s*)?(['`])((?:(?!\1).)+)\1?(?:\s*:\s*(['`])((?:(?!\3).)+))?/g)]
    .flatMap(m => [m[2], m[4]]).filter((s): s is string => !!s && !s.startsWith('partner: ${'))
    .map(s => s.replace(/\$\{((?:[^{}]|\{[^}]*\})*)\}/g, (_, e: string) => stands.find(([re]) => re.test(e))?.[1] ?? '7'))
}

describe('the mappers’ warnings in the reader’s language (#1530)', () => {
  it('every warning the mappers write has a row in the table', () => {
    const all = ['analyze.ts', 'map-invoice.ts', 'map-movement.ts', 'map-cash-sale.ts', 'matching.ts'].flatMap(sentences)
    expect(all.length).toBeGreaterThan(22)
    expect(all.filter(s => !warningKey(s))).toEqual([])
  })

  it('a discount stated and one guessed, both halves of one `? :`; the guess is said once', () => {
    const [stated, guessed] = ['documentDiscount', 'guessedDiscount'].map(k => sentences('map-invoice.ts').find(s => warningKey(s)?.key === k))
    expect([!!stated, !!guessed]).toEqual([true, true])
    const found = [{ figure: 'guessedDiscount', expected: 110, stated: 100 }] as any
    expect(shownWarnings([stated!, guessed!], found)).toEqual([stated!])
    expect(shownWarnings([stated!, guessed!], [{ figure: 'net', expected: 1, stated: 2 }] as any)).toHaveLength(2)
    expect(shownWarnings([guessed!], null)).toEqual([guessed!])
  })

  it('why a document is a duplicate, each reason `dedupe.ts` and `standing.ts` give', () => {
    const reasons = [...['dedupe.ts', 'standing.ts'].map(f => source(`services/src/biz/doc-import/${f}`)).join('\n').matchAll(/(['`])(already (?:(?!\1).)+)\1/g)].map(m => m[2].replace(/\$\{[^}]*\}/g, 'x:1'))
    expect(reasons.map(r => warningKey(`${r} (INV-7)`))).toEqual(['Draft', 'Issued', 'Day', 'Booked'].map(k => ({ key: `duplicate${k}`, params: { number: 'INV-7' } })))
    // #1700: one that may be another supplier's, in the review, in the import's answer, and to a role that may not read it.
    expect([`${SUPPLIER_UNSURE} (BILL-7)`, `${SUPPLIER_UNSURE} — BILL-7`, SUPPLIER_UNSURE].map(warningKey)).toEqual([...Array(2).fill({ key: 'supplierUnsure', params: { number: 'BILL-7' } }), { key: 'supplierUnsureHere', params: {} }])
  })

  it('#1700: whose document it is, asked with what differs, in every language; „Allow duplicates" only where it names somebody else', () => {
    // Every word `dedupe.ts` can put behind the question (and a status of a query, which is none).
    const text = ['dedupe.ts', 'hand-delivery.ts'].map(f => source(`services/src/biz/doc-import/${f}`)).join('\n'), said = new Set([...text.matchAll(/, '([a-z ]+)'\]|&& '([a-z ]+)'|\? '((?:no supplier|the) number[a-z ]+)'/g)].map(m => m[1] ?? m[2] ?? m[3]))
    expect([...said].filter(w => w !== 'cancelled').sort()).toEqual(Object.keys(DIFFERS_WORDS).sort())
    for (const [q, key] of [[PAPER_UNSURE, 'paperUnsure'], [SUPPLIER_UNSURE, 'supplierUnsure'], [OWN_UNSURE, 'ownUnsure']]) for (const said of [`${q}: supplier name, total (BILL-7)`, `${q}: supplier name, total — BILL-7`]) {
      expect(warningKey(said)).toEqual({ key, params: { number: 'BILL-7', differs: 'supplier name, total' } })
      expect(warningText(said, (k, p) => (p.differs ? `<${k}> ${p.number} ${p.differs}` : `<${k}>`))).toBe(`<docImport.warn.${key}> BILL-7 <docImport.differs.supplierName>, <docImport.differs.total>`)
    }
    for (const l of ['en', 'bg', 'de', 'mk']) {
      const { docImport, files } = JSON.parse(source(`ui-shared/src/locales/${l}.json`))
      expect([l, Object.keys(docImport.differs).sort()]).toEqual([l, Object.values(DIFFERS_WORDS).sort()])
      expect([l, ...['supplierUnsure', 'ownUnsure', 'paperUnsure', 'supplierUnsureHere'].map(k => docImport.warn[k].includes(files.batch.allowDuplicate))]).toEqual([l, true, true, false, false])
    }
  })

  it('says the figures of a line, and none to a role without costs', () => {
    const w = '"Болт М10": quantity 5 × price 2 = 10.00 but the document prints 100 — VERIFY before committing'
    expect(warningKey(w)).toEqual({ key: 'value', params: { text: 'Болт М10', quantity: '5', price: '2', expected: '10.00', stated: '100' } })
    const [filtered] = withoutStockFigures({ target: 'movement', warnings: [w] }).warnings
    expect(warningKey(filtered)).toEqual({ key: 'valueWithheld', params: { text: 'Болт М10', quantity: '5' } })
    const wrapped = '"Болт": quantity -79 did not reconcile with the printed value 7943 — read as -7943 (wrapped-number truncation)'
    for (const s of [wrapped, withoutStockFigures({ target: 'movement', warnings: [wrapped] }).warnings[0]]) expect(warningKey(s)).toEqual({ key: 'wrapped', params: { text: 'Болт', read: '-79', quantity: '-7943' } })
  })

  it('#1571: a line nobody states a price of: that it will be booked at 0, and to a role without costs that it may not', () => {
    const w = noCostWarning('7')
    expect(warningKey(w)).toEqual({ key: 'noCost', params: { text: '7' } })
    const [filtered] = withoutStockFigures({ target: 'movement', warnings: [w] }).warnings
    expect(warningKey(filtered)).toEqual({ key: 'noCostWithheld', params: { text: '7' } })
    for (const s of [w, filtered]) {
      const doc = { fileId: 'f', filename: 'f.pdf', docKind: 'goods_receipt', mapped: { lines: [] }, diagnostics: { perLine: [], warnings: [s] } }
      expect([preselectedDocs([doc]), expandedDocs([doc])]).toEqual([[], ['f']])
      expect(preselectedDocs([{ ...doc, diagnostics: { perLine: [], warnings: [] } }])).toEqual(['f'])
    }
  })

  it('#1571: a free line, figures that do not agree and a currency hold the document back from the pre-selection', () => {
    const free = freeLineWarning('A')
    const withheld = (w: string) => withoutStockFigures({ target: 'movement', warnings: [w] }).warnings[0]
    const all: Array<[string, string]> = [
      [free, 'freeLine'], [withheld(free), 'freeLineWithheld'],
      [currencyWarning('A', { currency: 'USD', rate: 1, foreign: true }, 'EUR')!, 'foreignPrice'], [currencyWarning('A', { currency: 'BGN', rate: 1, unsure: true }, 'EUR')!, 'currencyUnsure'],
      [misfitWarning('A', { quantity: 10, price: 2, value: 15 }), 'value'],
      [billCurrencyWarning({ currency: 'USD', rate: 1, foreign: true }, 'EUR')!, 'foreignPrices'], [billCurrencyWarning({ currency: 'EUR', rate: 1, unsure: true }, 'EUR')!, 'currencyUnsureAll'],
      [VAT_UNSURE, 'vatUnsure'], [sentences('map-movement.ts').find(s => warningKey(s)?.key === 'saleCost')!, 'saleCost'],
    ]
    expect([currencyWarning('A', { currency: 'EUR', rate: 1 }, 'EUR'), billCurrencyWarning({ currency: 'EUR', rate: 1 }, 'EUR')]).toEqual([null, null])
    for (const [w, key] of all) {
      expect([warningKey(w)?.key, w.includes('VERIFY before committing')]).toEqual([key, true])
      const doc = { fileId: 'f', filename: 'f.pdf', docKind: 'goods_receipt', mapped: { lines: [] }, diagnostics: { perLine: [], warnings: [w] } }
      expect([key, preselectedDocs([doc]), expandedDocs([doc])]).toEqual([key, [], ['f']])
    }
    expect(withheld(free)).not.toMatch(/value|cost of 0/)
  })

  it('#1602: what an import does to an average is said, with its figures and without; the document stays selected and opens', () => {
    const A = 'Кран 1/2" — мед', kept = (because: any) => averageKeptWarning(A, 0.4, because)
    const all: Array<[string, string, string, Record<string, string>]> = [
      [costJumpWarning(A, 2, 0.4), 'costJump', 'costJumpWithheld', { cost: '2', average: '0.4' }],
      [costJumpBooked(A, 2, 0.4), 'costJumpBooked', 'costJumpBookedWithheld', { cost: '2', average: '0.4' }],
      [kept({ why: 'free' }), 'keptFree', 'costKeptWithheld', { average: '0.4' }],
      [kept({ why: 'foreign', currency: 'USD', base: 'EUR' }), 'keptForeign', 'costKeptWithheld', { currency: 'USD', base: 'EUR', average: '0.4' }],
      [kept({ why: 'currency', currency: 'BGN', cost: 0.00123456 }), 'keptCurrency', 'costKeptWithheld', { cost: '0.001235', currency: 'BGN', average: '0.4' }],
      [kept({ why: 'vat', cost: 2 }), 'keptVat', 'costKeptWithheld', { cost: '2', average: '0.4' }],
      [kept({ why: 'figures', cost: 2 }), 'keptFigures', 'costKeptWithheld', { cost: '2', average: '0.4' }],
      [kept({ why: 'export', cost: 2 }), 'keptExport', 'costKeptWithheld', { cost: '2', average: '0.4' }],
      [costTakenBackWarning(A, { quantity: 10, cost: 2 }, { quantity: 8, cost: 3 }), 'costTakenBack', 'costTakenBackWithheld', { quantity: '10', was: '2', comes: '8', is: '3' }],
      [costGivenUpWarning(A, { quantity: 10, cost: 2 }, 0.4), 'costGivenUp', 'costGivenUpWithheld', { quantity: '10', was: '2', average: '0.4' }],
      [costNotTakenWarning(A, { quantity: 10, cost: 0.4 }, 2), 'costNotTaken', 'costNotTakenWithheld', { quantity: '10', average: '0.4', cost: '2' }],
      [costStaysWarning(A, { quantity: 10, cost: 20 }), 'costStays', 'costStaysWithheld', { quantity: '10', cost: '20' }],
      [costNotBookedWarning(A, 2), 'costNotBooked', 'costNotBookedWithheld', { cost: '2' }],
    ]
    for (const [w, key, bare, params] of all) {
      expect(warningKey(w)).toEqual({ key, params: { text: A, ...params } })
      const [withheld] = withoutStockFigures({ target: 'movement', warnings: [w] }).warnings
      expect(warningKey(withheld)).toEqual({ key: bare, params: { text: A, ...(params.quantity ? { quantity: '10' } : {}), ...(params.comes ? { comes: '8' } : {}) } })
      if (/Booked|TakenBack|GivenUp|NotTaken|Stays/.test(key)) continue
      for (const s of [w, withheld]) {
        const doc = { fileId: 'f', filename: 'f.pdf', docKind: 'goods_receipt', mapped: { lines: [] }, diagnostics: { perLine: [], warnings: [s] } }
        expect([key, preselectedDocs([doc]), expandedDocs([doc])]).toEqual([key, ['f'], ['f']])
      }
    }
  })

  it('#1602: goods sold on at a cost that is then corrected', () => {
    const w = averageOffWarning('A')
    expect([warningKey(w), withoutStockFigures({ target: 'movement', warnings: [w] }).warnings]).toEqual([{ key: 'averageOff', params: { text: 'A' } }, [w]])
  })

  it('#1602: the count beside the tick, one or many, in every language', () => {
    for (const [l, one, many] of [['en', '({n} line)', '({n} lines)'], ['bg', '({n} ред)', '({n} реда)'], ['de', '({n} Zeile)', '({n} Zeilen)'], ['mk', '({n} ред)', '({n} редови)']] as const) {
      const forms = JSON.parse(source(`ui-shared/src/locales/${l}.json`)).docImport.takeStatedCosts.split(' | ')
      expect([l, forms.length, forms[0].includes(one), forms[1].includes(many)]).toEqual([l, 2, true, true])
    }
    // Every screen hands the count to choose the form by.
    for (const f of ['web/src/modules/files/views/DocumentsView.vue', 'web/src/modules/files/views/FileUploadView.vue', 'ui-shared/src/components/DocImportDialog.vue']) {
      const uses = source(f).match(/docImport\.takeStatedCosts'.*/g) ?? []
      expect([f, uses.length > 0, uses.filter(u => !/^docImport\.takeStatedCosts', \{ n: (.+?) \}, \1\)/.test(u))]).toEqual([f, true, []])
    }
  })

  it('#1602: a document somebody else has in hand, or removed', () => {
    expect(warningKey(new DocFileBusyError('3000702001', '25.12. 00:03').message)).toEqual({ key: 'documentBusy', params: { number: '3000702001', until: '25.12. 00:03' } })
    expect(warningKey(new DocClaimLostError('3000702001').message)).toEqual({ key: 'documentLate', params: { number: '3000702001' } })
    expect(warningKey('DocFile not found')?.key).toBe('documentGone')
    expect(warningKey(newerStays('3000702001'))).toEqual({ key: 'documentNewer', params: { number: '3000702001' } })
  })

  it('#1602: the same goods changed by others all the while, alone and under the number of a removed document', () => {
    const { message } = new TransactionContendedError()
    expect([message, `42: ${message}`].map(warningKey)).toEqual([{ key: 'stockBusy', params: {} }, { key: 'stockBusyOf', params: { number: '42' } }])
  })

  it('#1602: another store, with the way, whose two ticks are named as the screens name them', () => {
    const t = (k: string, p: Record<string, string>) => (k === 'files.reconcile.otherStore' ? JSON.stringify(p) : `<${k}>`)
    expect(JSON.parse(reconcileRefusedText({ blocked: true, unmatchedLines: 0, otherStore: { booked: 'Main', named: 'Two' } }, t)!))
      .toEqual({ booked: 'Main', named: 'Two', force: '<files.delete.optForce>', duplicate: '<files.batch.allowDuplicate>' })
    for (const l of ['en', 'bg', 'de', 'mk']) {
      const s: string = JSON.parse(source(`ui-shared/src/locales/${l}.json`)).files.reconcile.otherStore
      expect([l, [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()]).toEqual([l, ['booked', 'duplicate', 'force', 'named']])
    }
  })

  it('#1563: a document that is here already, as the review writes it and as the import answers it', () => {
    for (const [reason, key] of [['already imported as a draft', 'duplicateDraft'], ['already issued', 'duplicateIssued'], ['already imported (salesAnalysis:2026-12-10)', 'duplicateDay'], ['already booked (stokrazp:3000702001)', 'duplicateBooked']]) {
      expect([`${reason} (N-2026-1)`, `${reason} — N-2026-1`].map(warningKey)).toEqual([{ key, params: { number: 'N-2026-1' } }, { key, params: { number: 'N-2026-1' } }] as any)
    }
  })

  it('the till’s overlap, a partner nobody knows, a direction; another text stays as it is', () => {
    expect(warningKey(tillOverlapWarning({ reference: 'r', lines: 3, quantity: 12 } as any))).toEqual({ key: 'tillOverlap', params: { n: '3', quantity: '12' } })
    expect(warningKey(unmatchedPartnerWarning('Обект 2'))).toEqual({ key: 'noPartner', params: { name: 'Обект 2' } })
    const t = (key: string) => key
    expect(warningText('document is outgoing, this page imports incoming documents', t)).toBe('docImport.warn.isSale')
    expect(warningText('document is incoming, this page imports outgoing documents', t)).toBe('docImport.warn.isPurchase')
    expect(warningText('something else', t)).toBe('something else')
    expect([kindText('goods_receipt', t), kindText('new_kind', t), kindText(null, t)]).toEqual(['docImport.kind.goods_receipt', 'new_kind', ''])
  })

  it('every language has every sentence, with the same figures', () => {
    const read = (l: string) => JSON.parse(source(`ui-shared/src/locales/${l}.json`)).docImport
    const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()
    const en = read('en')
    for (const l of ['en', 'bg', 'de', 'mk']) {
      const own = read(l)
      expect(Object.keys(own.warn).sort()).toEqual([...WARNING_KEYS].sort())
      expect(Object.keys(own.kind).sort()).toEqual([...KIND_KEYS].sort())
      expect(Object.keys(own.state).sort()).toEqual([...STATE_KEYS].sort())
      expect(Object.keys(own.refused).sort()).toEqual([...REFUSED_KEYS].sort())
      for (const [k, s] of Object.entries<string>({ ...own.warn, ...own.arithmetic })) expect({ l, k, holes: holes(s) }).toEqual({ l, k, holes: holes({ ...en.warn, ...en.arithmetic }[k]) })
    }
  })

  it('#1551: a refused document is said in the reader\'s language under its number, any other answer as it came', () => {
    const t = (k: string) => `<${k}>`
    expect(refusedText({ refused: 'bill', reference: '42', error: 'English' }, t)).toBe('42: <docImport.refused.bill>')
    // #1593: a reconcile that booked nothing, on both screens of Files.
    expect(reconcileRefusedText({ refused: 'no_cost', reference: '42', error: 'English' }, t)).toBe('42: <files.reconcile.noCost>')
    expect(reconcileRefusedText({ refused: 'other', error: 'English' }, t)).toBe('English')
    expect(reconcileRefusedText({ blocked: true, unmatchedLines: 2 }, t)).toContain('files.reconcile.unmatchedBlock')
    // #1713: nobody said yet whose another movement of its number is.
    expect(reconcileRefusedText({ blocked: true, unmatchedLines: 0, others: [{ whose: 'mine' }, { whose: null }] }, t)).toContain('files.reconcile.whoseFirst')
    expect(reconcileRefusedText({}, t)).toBeNull()
    for (const [view, answer] of [['DocumentsView', 'res'], ['FileUploadView', 'data']]) {
      expect(readFileSync(join(PACKAGES, `web/src/modules/files/views/${view}.vue`), 'utf8').replaceAll('\r\n', '\n')).toMatch(new RegExp(`const notBooked = reconcileRefusedText\\(${answer}, t\\)\\n +if \\(notBooked\\) (?:\\{ )?showError\\(notBooked\\)`))
    }
    expect(refusedText({ refused: 'order' }, t)).toBe('<docImport.refused.order>')
    expect(refusedText({ error: 'already issued' }, t)).toBe('already issued')
  })

  it('#1556: what a role may not see is said in the reader\'s language, and so is a direction that was a guess', () => {
    const t = (k: string) => `<${k}>`
    expect(refusedText({ error: `created, but convert failed: x; ${HIDDEN_CONVERSION}` }, t)).toBe('created, but convert failed: x; <docImport.warn.stockNoteHidden>')
    expect([HIDDEN, ALREADY_HERE].map(w => warningText(w, t))).toEqual(['<docImport.warn.documentHidden>', '<docImport.warn.duplicateHere>'])
    expect(refusedText({ refused: 'sales_invoice', reference: '42', guessed: true }, t)).toBe('42: <docImport.refused.sales_invoice>. <docImport.refusedGuess>')
    for (const l of ['en', 'bg', 'de', 'mk']) expect(JSON.parse(source(`ui-shared/src/locales/${l}.json`)).docImport.refusedGuess).toBeTruthy()
    // The day's cash sale without its number is the same warning, and still stops the pre-selection.
    const w = tillOverlapWarning({ reference: 'salesAnalysis:2026-12-01', docNumber: 'CS-9', lines: 3, quantity: 12 })
    const [hidden] = tillFor({}, { warnings: [w] }).warnings
    expect(hidden).not.toMatch(/CS-9|salesAnalysis/)
    expect(hidden).toMatch(/VERIFY/)
    expect(warningKey(hidden)).toEqual(warningKey(w))
    const own = tillOverlapWarning({ reference: 'salesAnalysis:2026-12-01', docNumber: null, lines: 3, quantity: 12 })
    expect(tillFor({}, { warnings: [own] }).warnings).toEqual([own])
  })

  it('a snapshot that was not compared says why, in words every language has', () => {
    const t = (key: string, params: Record<string, string>) => `<${key}>${params.reason ?? ''}`
    // `compareRefusal`: the first is of a role that may not read stock, the second of one that may and sees no costs.
    expect(notComparedText({ error: 'English', code: 'permission_required' }, t)).toBe('<files.compare.notYourRole>')
    expect(notComparedText({ error: 'English', code: 'capability_required' }, t)).toBe('<files.compare.costsNotYourRole>')
    expect(notComparedText({ error: 'No warehouse' }, t)).toBe('<files.compare.failed>No warehouse')
    for (const locale of ['en', 'bg', 'de', 'mk']) {
      const { compare } = JSON.parse(source(`ui-shared/src/locales/${locale}.json`)).files
      expect([locale, !!compare.notYourRole, !!compare.costsNotYourRole, compare.failed.includes('{reason}')]).toEqual([locale, true, true, true])
    }
  })
})
