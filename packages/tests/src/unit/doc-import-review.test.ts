import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { analyzeDocuments } from 'services/biz/doc-import/analyze'
import { MAX_TEXT, MOVEMENT_KINDS } from 'services/biz/doc-import/detect'
import { comparedWithTotal, storedComparedWithTotal } from 'services/biz/doc-import/arithmetic'
import { withoutStockFigures } from 'services/biz/doc-import/cost-view'
import {
  docWarnings, documentPrice, expandedDocs, isStockDocument, markScans, needsReview, opensExpanded, preselectedDocs, scanWithoutTotal,
  shownMismatches, storedPrice,
  type AnalyzedDoc, type ArithmeticMismatch,
} from 'ui-shared/composables/useDocImport'

/** #1530: what the review says of a document, what it selects, and what a role without costs is told. */
const doc = (over: Partial<AnalyzedDoc> = {}): AnalyzedDoc =>
  ({ fileId: 'a', filename: 'a.pdf', docKind: 'invoice', arithmetic: [], mapped: { lines: [] }, diagnostics: { perLine: [], warnings: [] }, ...over })
const net: ArithmeticMismatch = { figure: 'net', expected: 42, stated: 47 }
const fail = (check: string) => ({ status: 'needs_review' as const, checks: [{ check, status: 'fail', details: '3000 × 0.0213 = 63.9000 ≠ 64' }] })

describe('„needs review" only beside a reason in words', () => {
  it('a rounded price the reader alone calls wrong is not one', () => {
    const rounded = doc({ validation: fail('line_1_arithmetic') })
    expect(docWarnings(rounded)).toEqual([])
    expect(needsReview(rounded)).toBe(false)
    expect(needsReview(doc({ validation: { status: 'needs_review', checks: [] } }))).toBe(false)
  })

  it('a verdict, a warning and another failed check are, each with its words', () => {
    expect(needsReview(doc({ arithmetic: [net] }))).toBe(true)
    expect(needsReview(doc({ diagnostics: { perLine: [], warnings: ['no document number'] } }))).toBe(true)
    const eik = doc({ validation: fail('supplier_eik') })
    expect(docWarnings(eik)).toHaveLength(1)
    expect(needsReview(eik)).toBe(true)
  })

  it('where the figures could not be judged, or by an older server, the reader’s own check is said', () => {
    expect(docWarnings(doc({ arithmetic: [{ figure: 'unchecked' }], validation: fail('line_1_arithmetic') }))).toHaveLength(1)
    expect(docWarnings(doc({ arithmetic: undefined, validation: fail('lines_sum_net') }))).toHaveLength(1)
  })
})

describe('what the import dialog selects and opens', () => {
  const docs = [
    doc({ fileId: 'good' }), doc({ fileId: 'scan', readFrom: 'scan' }), doc({ fileId: 'wrong', arithmetic: [net] }),
    doc({ fileId: 'unchecked', arithmetic: [{ figure: 'unchecked' }] }), doc({ fileId: 'withheld', arithmetic: [{ figure: 'withheld' }] }),
    doc({ fileId: 'twice', duplicate: { id: 'x', number: '1', reason: 'r' } }), doc({ fileId: 'broken', error: 'e', mapped: undefined, readFrom: 'scan' }),
  ]
  it('selects what adds up, and opens a scan and what does not', () => {
    expect(preselectedDocs(docs)).toEqual(['good', 'scan'])
    expect(expandedDocs(docs)).toEqual(['scan', 'wrong', 'unchecked', 'withheld'])
  })
})

describe('which documents the screens mark and open', () => {
  it('the import dialog marks what the extraction read from an image', () => {
    const docs = [doc({ fileId: 'a' }), doc({ fileId: 'b' })]
    markScans(docs, [{ fileId: 'a', method: 'tesseract' }, { fileId: 'b', method: 'native' }])
    expect(docs.map(d => d.readFrom)).toEqual(['scan', undefined])
  })
  it('the Files review opens a scan and what may be one, and whatever needs a person', () => {
    expect([{ readFrom: 'scan' }, { readFrom: 'unknown' }, { hasBlocking: true }, { unmatched: 1 }].map(r => opensExpanded(r as any))).toEqual([true, true, true, true])
    expect([{ readFrom: 'text' }, { readFrom: null }, {}].map(r => opensExpanded(r as any))).toEqual([false, false, false])
  })
  it('a sale among purchases is not selected, one whose direction is a guess is (#1550)', () => {
    const says = (fileId: string, w: string) => doc({ fileId, diagnostics: { perLine: [], warnings: [w] } })
    expect(preselectedDocs([
      says('sale', 'document is outgoing, this page imports incoming documents'), says('purchase', 'document is incoming, this page imports outgoing documents'),
      says('guess', 'could not confirm the org identity in the text — direction is a guess'),
    ])).toEqual(['guess'])
  })
  it('a guessed discount is not selected', () => {
    expect(preselectedDocs([doc({ fileId: 'guess', arithmetic: [{ figure: 'guessedDiscount', expected: 100, stated: 95, rate: 5 }] })])).toEqual([])
  })
})

describe('the price beside the paper (#1530)', () => {
  it('is the printed one, and the stored one is said where a screen shows another', () => {
    expect(documentPrice({ unitPrice: 0.53, printedPrice: 0.35 }, false)).toBe(0.35)
    expect(storedPrice(0.53, 0.35)).toBe(0.53)
    // 3000 × 0.0213 = 64.00: stored as 0.021333, which reads the same.
    expect(storedPrice(0.021333, 0.0213)).toBeNull()
    expect(storedPrice(0.53, null)).toBeNull()
  })
})

describe('a scan with no total to check its lines against (#1530)', () => {
  const read = (extraction: any) => ({ extraction, validation: { status: 'valid', checks: [] } }) as any
  const line = { description: 'Болт', quantity: 1, unit_price: 10, total: 10 }

  it('was compared: a net, or an invoice’s total, and a value on every line', () => {
    expect(comparedWithTotal(read({ line_items: [line], net_total: 10 }))).toBe(true)
    expect(comparedWithTotal(read({ line_items: [line], gross_total: 12 }))).toBe(true)
    expect(comparedWithTotal(read({ line_items: [{ ...line, total: null }], net_total: 10 }))).toBe(true)      // quantity × price
    expect(comparedWithTotal(read({ line_items: [line, { description: 'заглавие' }], net_total: 10 }), true)).toBe(true)
  })

  it('was not: no net and no total, a zero one, no line, or a line without a value', () => {
    expect(comparedWithTotal(read({ line_items: [line] }))).toBe(false)
    expect(comparedWithTotal(read({ line_items: [line], net_total: 0 }))).toBe(false)
    expect(comparedWithTotal(read({ line_items: [], net_total: 10 }))).toBe(false)
    expect(comparedWithTotal(read({ line_items: [line, { description: 'Гайка', quantity: 5 }], net_total: 10 }))).toBe(false)
    // A stock note is judged by its net and its printed values only.
    expect(comparedWithTotal(read({ line_items: [line], gross_total: 12 }), true)).toBe(false)
    expect(comparedWithTotal(read({ line_items: [{ ...line, total: null }], net_total: 10 }), true)).toBe(false)
  })

  it('of an older analysis, by the reader’s own check', () => {
    const stored = (...checks: Array<[string, string]>) => storedComparedWithTotal({ validation: { status: 'valid', checks: checks.map(([check, status]) => ({ check, status, details: '' })) } as any })
    expect([stored(['lines_sum_net', 'pass']), stored(['lines_sum_net', 'skip']), stored(), stored(['lines_sum_net', 'pass'], ['unchecked_quantities', 'warn'])]).toEqual([true, false, false, false])
  })

  it('the import dialog: a scan with a total is selected, one without is not and says why, a text document is not affected', () => {
    const docs = [doc({ fileId: 'total', readFrom: 'scan', summed: true }), doc({ fileId: 'none', readFrom: 'scan', summed: false }), doc({ fileId: 'text', summed: false })]
    expect(preselectedDocs(docs)).toEqual(['total', 'text'])
    expect(docs.map(needsReview)).toEqual([false, true, false])
    expect(docs.map(scanWithoutTotal)).toEqual([null, 'scan', null])
    expect([scanWithoutTotal({ readFrom: 'unknown', noTotal: true }), scanWithoutTotal({ readFrom: 'scan', noTotal: false, mapped: {}, summed: false })]).toEqual(['unknown', null])
  })
})

describe('a role without costs', () => {
  const line: ArithmeticMismatch = { figure: 'line', line: 1, quantity: 6, unitPrice: 3.5, expected: 21, stated: 42 }

  it('reads that a stock document does not add up, never by how much; an invoice in full', () => {
    expect(shownMismatches([line, net], true, false)).toEqual([{ figure: 'withheld' }])
    expect(shownMismatches([line, net], true, true)).toEqual([line, net])
    expect(shownMismatches([line, net], false, false)).toEqual([line, net])
    expect(shownMismatches([{ figure: 'unchecked' }], true, false)).toEqual([{ figure: 'unchecked' }])
    expect([shownMismatches([], true, false), shownMismatches(null, true, false)]).toEqual([[], []])
  })

  it('the price a stock document prints; an invoice’s is no cost', () => {
    expect([documentPrice({ printedPrice: 4 }, false), documentPrice({ printedPrice: 4 }, true), documentPrice({ unitPrice: 3 }, false)]).toEqual([null, 4, 3])
    expect(documentPrice({ unitCost: 0.77 } as any, true)).toBeNull()
  })

  it('the client’s list of stock kinds is the server’s', () => {
    for (const docKind of MOVEMENT_KINDS) expect({ docKind, stock: isStockDocument({ docKind }) }).toEqual({ docKind, stock: true })
    expect([isStockDocument({ target: 'movement' }), isStockDocument({ target: 'bill', docKind: 'invoice' }), isStockDocument(null)]).toEqual([true, false, false])
  })

  it('the server sends it no price and no value of a stock document', () => {
    const verify = '"Гайка": quantity 6 × price 3.55 = 21.33 but the document prints 42.77 — VERIFY before committing'
    const wrapped = '"Винт": quantity 6 did not reconcile with the printed value 42.77 — read as 60 (wrapped-number truncation)'
    const row = {
      docKind: 'goods_receipt', arithmetic: [{ ...line, unitPrice: 3.55, expected: 21.33, stated: 42.77 }], warnings: [verify, wrapped, 'no document number'],
      diagnostics: { perLine: [], warnings: [verify] }, validation: fail('line_1_arithmetic'),
      lines: [{ quantity: 6, unitPrice: 3.55, messages: [verify] }], mapped: { lines: [{ quantity: 6, printedPrice: 3.55 }] }, extraMovements: [{ lines: [{ printedPrice: 3.55 }] }],
    }
    const sent = withoutStockFigures(row)
    expect(JSON.stringify(sent)).not.toMatch(/3\.55|21\.33|42\.77|63\.9/)
    expect(sent.arithmetic as any).toEqual([{ figure: 'withheld' }])
    expect(sent.warnings[0]).toMatch(/^"Гайка": quantity 6 .* — VERIFY before committing$/)     // still blocks, still names its line
    expect(sent.lines[0]).toMatchObject({ quantity: 6, unitPrice: null })
    expect(row.arithmetic[0].stated).toBe(42.77)                                                // the stored one is not touched
    expect(withoutStockFigures({ ...row, docKind: 'invoice' })).toEqual({ ...row, docKind: 'invoice' })
    const by = (arithmetic: ArithmeticMismatch[]) => withoutStockFigures({ docKind: 'unknown', target: 'movement', arithmetic }).arithmetic
    expect([by([net]), by([]), by([{ figure: 'unchecked' }])]).toEqual([[{ figure: 'withheld' }], [], [{ figure: 'unchecked' }]])
  })
})

describe('what an analysis is given and what it leaves out (#1530)', () => {
  it('a text of any length is cut to what the Files app stores', async () => {
    let cut: unknown[] = []
    const text = { slice: (...a: unknown[]) => { cut = a; throw new Error('cut') } } as any
    expect((await analyzeDocuments('org', 'bill', [{ fileId: 'a', filename: 'a.pdf', text }]))[0].error).toBe('cut')
    expect(cut).toEqual([0, MAX_TEXT])
  })
  it('a price list’s printed prices and our costs (#1536), to a role without costs', () => {
    const line = { productId: 'p', productName: 'Болт', quantity: 0 }
    expect(withoutStockFigures({ docKind: 'goods_receipt', priceOnly: [{ ...line, unitCost: 3, printedPrice: 5 }] }).priceOnly).toEqual([line])
  })
})

describe('the screens ask these, and nothing of their own', () => {
  const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
  const source = (p: string) => readFileSync(join(PACKAGES, p), 'utf8')
  const dialog = source('ui-shared/src/components/DocImportDialog.vue')

  it('the import dialog: its selection, its open rows, its chip', () => {
    expect(dialog).toContain('selectedIds.value = preselectedDocs(docs)')
    expect(dialog).toContain('expanded.value = expandedDocs(docs)')
    expect(dialog).toContain('markScans(docs, extractedOk.value)')
    expect(source('web/src/modules/files/views/DocumentsView.vue')).toContain('if (opensExpanded(r)) expandedDocs.add(r.docFileId)')
    expect(dialog).toContain('v-else-if="needsReview(item.doc)"')
    expect(dialog).not.toContain('needs_review')
  })

  it('every list of mismatches says whether the document is a stock one, and asks the role', () => {
    for (const [file, n] of [['ui-shared/src/components/doc-import/DocImportWarnings.vue', 1], ['web/src/modules/files/views/DocumentsView.vue', 2], ['web/src/modules/files/views/FileUploadView.vue', 1]] as const) {
      const uses = source(file).match(/<DocArithmetic [^>]*>/g) ?? []
      expect({ file, uses: uses.length, gated: uses.filter(u => /:stock="isStockDocument\(/.test(u) && /:no-total="scanWithoutTotal\(/.test(u)).length }).toEqual({ file, uses: n, gated: n })
    }
    expect(source('ui-shared/src/components/doc-import/DocArithmetic.vue')).toContain("shownMismatches(props.mismatches, props.stock, useAccess().can('products.costs'))")
    expect(source('ui-shared/src/components/doc-import/DocImportLines.vue')).toContain('documentPrice(l, seesCosts.value)')
    expect(source('web/src/modules/files/views/FileUploadView.vue')).toContain('documentPrice(l, seesCosts.value)')
    expect(source('web/src/modules/files/views/DocumentsView.vue')).toContain('(isStockDocument(r) && !seesCosts.value)')
  })
})
