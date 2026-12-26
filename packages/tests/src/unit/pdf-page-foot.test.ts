import { describe, it, expect } from 'bun:test'
import { evaluateRenderedPage, markdownToPdf } from 'reporting/pdf/base.pdf'
import { buildInvoiceHtml, generateInvoicePDF, INVOICE_MARGIN } from 'reporting/pdf/invoice.pdf'
import { buildCompanionHtml, generateCompanionDocPDF } from 'reporting/pdf/companion-doc.pdf'
import { buildStockMovementHtml, generateStockMovementPDF } from 'reporting/pdf/stock-movement.pdf'
import { buildListHtml, generateInvoicingListPDF } from 'reporting/pdf/invoicing-list.pdf'
import { formFootTemplate } from 'reporting/pdf/page-foot'
import { pageMargin } from 'reporting/pdf/page-margins'
import { pdfPageGeometry, type PageGeometry } from '../helpers/pdf-page-geometry'

/**
 * No line prints over the page foot, on any page of any PDF (#1256).
 *
 * goran, 2026-12-15: a 43-line proforma printed its 33rd line through the foot's rule and
 * „Software product LGR https://lgrai.app". The document forms painted their foot as a fixed box
 * in the page area, which Chrome repeats on every page but lays the lines out under. Every page
 * but the last ran into it. Each form now hands its foot to Chrome as the footer template, printed
 * in the bottom margin (`page-foot.ts`), as the lists and the markdown documents already did.
 *
 * Measured on the PDF itself, page by page (`helpers/pdf-page-geometry.ts`): Chrome clips the
 * body to the page area, so a foot that starts below that clip meets no line, whatever the page
 * holds. Every document here runs over several pages, where the old foot failed.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const RENDER_TIMEOUT = 120_000
/** CSS px per mm. */
const PX_PER_MM = 96 / 25.4

const FOOTER = 'Регал ООД, гр. Пазарджик, ул. Пловдивска 110'

/** The pages whose foot is missing or starts above the bottom of the page area; none, when the foot is clear. */
function overlapping(pages: PageGeometry[]) {
  return pages
    .map((p, i) => ({ page: i + 1, bodyBottom: Math.round(p.bodyBottom * 10) / 10, footTop: p.footTop }))
    .filter(p => p.footTop === null || p.footTop < p.bodyBottom)
}

function expectClearOnEveryPage(pdf: Uint8Array | undefined, minPages: number) {
  expect(pdf).toBeDefined()
  const pages = pdfPageGeometry(pdf!)
  expect(pages.length).toBeGreaterThanOrEqual(minPages)
  expect(overlapping(pages)).toEqual([])
  return pages
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => ({
  description: `${230500 + i} Свредло ф${(3 + i / 2).toFixed(1)} - КОБАЛТ`,
  quantity: 10, unit: 'pcs', unitPrice: 1.5, taxRate: 20, lineTotal: 18,
}))

const invoice = (type: string, n: number) => ({
  invoiceNumber: type === 'proforma' ? 'PRF-2026-00002' : '3000000001', type, direction: 'outgoing', status: 'sent',
  issueDate: new Date('2026-12-15'), currency: 'EUR', subtotal: 15 * n, taxTotal: 3 * n, total: 18 * n, lines: lines(n),
}) as any

describe('the page foot prints below the last line of every page (#1256)', () => {
  it('on a proforma of 45 lines, the one goran printed: its first page ends in lines', async () => {
    const pdf = await generateInvoicePDF(invoice('proforma', 45), { name: 'Регал ООД' } as any, { companyName: 'СИМИД ООД' } as any, undefined, { locale: 'en', footerText: FOOTER })
    const pages = expectClearOnEveryPage(pdf, 2)
    // The measurement reads the page as printed: the page area ends at the form's bottom margin.
    const margin = parseFloat(INVOICE_MARGIN.bottom) * PX_PER_MM
    for (const p of pages) expect(Math.abs(p.bodyBottom - (p.sheet - margin))).toBeLessThan(2)
  }, RENDER_TIMEOUT)

  it('on a sales invoice of 45 lines, its original and its copy (four pages)', async () => {
    const pdf = await generateInvoicePDF(invoice('invoice', 45), { name: 'Регал ООД' } as any, { companyName: 'СИМИД ООД' } as any, undefined, { locale: 'bg', footerText: FOOTER })
    expectClearOnEveryPage(pdf, 4)
  }, RENDER_TIMEOUT)

  it('on a certificate of conformity of 70 lines', async () => {
    const pdf = await generateCompanionDocPDF({
      kind: 'certificate', number: 'CERT-2026-00001', date: new Date('2026-12-15'),
      recipient: { name: 'СИМИД ООД' }, supplier: { name: 'Регал ООД' },
      lines: lines(70).map(l => ({ name: l.description, unit: 'pcs', quantity: 10, note: 'EN 10204 3.1' })),
      sourceDocs: [{ label: 'Фактура', number: '3000000001', date: new Date('2026-12-15') }],
      footerText: FOOTER, locale: 'bg',
    })
    expectClearOnEveryPage(pdf, 2)
  }, RENDER_TIMEOUT)

  it('on a stock movement of 90 lines', async () => {
    const pdf = await generateStockMovementPDF({
      number: 'SM-2026-00042', date: '2026-12-15T00:00:00.000Z', type: 'transfer',
      from: { name: 'Основен склад' }, to: { name: 'Склад Изток' },
      lines: lines(90).map(l => ({ name: l.description, unit: 'pcs', quantity: 10 })),
      footerText: FOOTER, locale: 'bg',
    } as any)
    expectClearOnEveryPage(pdf, 2)
  }, RENDER_TIMEOUT)

  it('on a list export of 150 documents', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({
      invoiceNumber: `INV-${3000000001 + i}`, type: 'invoice', direction: 'outgoing', status: 'paid',
      issueDate: new Date('2026-12-01'), dueDate: new Date('2026-12-31'), contactName: 'СИМИД ООД', currency: 'EUR', total: 120,
    }))
    const pdf = await generateInvoicingListPDF({ title: 'Документи', orgName: 'Регал ООД', mode: 'compact', locale: 'bg', rows } as any)
    expectClearOnEveryPage(pdf, 2)
  }, RENDER_TIMEOUT)

  it('on a markdown document (order sheet, payslip, statement) of 150 rows', async () => {
    const md = ['| № | Артикул | Количество |', '|---|---|---|', ...lines(150).map((l, i) => `| ${i + 1} | ${l.description} | 10 |`)].join('\n')
    expectClearOnEveryPage(await markdownToPdf(md, { locale: 'bg' }), 2)
  }, RENDER_TIMEOUT)
})

describe("Chrome's box for the footer template reaches into the page area", () => {
  // Why the foot stays where Chrome puts it, at the foot of its box (page-foot.ts): the box is as
  // tall as the bottom margin but ends 5.2 mm above the sheet's edge, so its top is among the
  // lines. A foot lifted to the top of the box, which is how the first fix was tried, prints over
  // them again. Should this fail, Chrome has moved the box: the warning in page-foot.ts is out of date.
  it('a foot lifted to the top of its box starts above the bottom of the page area', async () => {
    const lifted = formFootTemplate(FOOTER, 'bg').replace('<div style="', '<div style="align-self:flex-start;')
    const md = Array.from({ length: 120 }, (_, i) => `Ред ${i + 1}`).join('\n\n')
    const pages = pdfPageGeometry((await markdownToPdf(md, { margin: pageMargin('8mm', '14mm'), footerHtml: lifted }))!)
    expect(pages.length).toBeGreaterThanOrEqual(2)
    expect(overlapping(pages)).toHaveLength(pages.length)
  }, RENDER_TIMEOUT)
})

describe('no document paints a box of its own that every page repeats, but the draft mark', () => {
  // The other half of the guard: the measurement above reads the footer template, and a foot put
  // back into the body as a fixed box would be drawn inside the page area, where it does not look.
  // Asked of the page as Chrome lays it out, every stylesheet applied, as `pdf-page-layout` does.
  const FIXED = `[...document.querySelectorAll('body *')].filter(e => getComputedStyle(e).position === 'fixed').map(e => e.className)`
  const party = { name: 'СИМИД ООД' }
  const documents: [string, () => { html: string; css: string }][] = [
    ['a sales invoice', () => buildInvoiceHtml(invoice('invoice', 3), { name: 'Регал ООД' } as any, { companyName: 'СИМИД ООД' } as any, undefined, { locale: 'bg', footerText: FOOTER })],
    ['a certificate', () => buildCompanionHtml({ kind: 'certificate', number: 'C-1', date: new Date('2026-12-15'), recipient: party, supplier: party, lines: [{ name: 'Болт', quantity: 1 }], sourceDocs: [], footerText: FOOTER, locale: 'bg' })],
    ['a stock movement', () => buildStockMovementHtml({ number: 'SM-1', date: '2026-12-15', type: 'transfer', lines: [{ name: 'Болт', quantity: 1 }], footerText: FOOTER, locale: 'bg' } as any)],
    ['a list export', () => buildListHtml({ title: 'Документи', orgName: 'Регал ООД', mode: 'compact', locale: 'bg', rows: [] } as any)],
  ]
  for (const [name, build] of documents) {
    it(`${name}`, async () => {
      const { html, css } = build()
      expect(await evaluateRenderedPage<string[]>(html, { css }, FIXED)).toEqual([])
    }, RENDER_TIMEOUT)
  }

  it('a draft keeps its watermark, which is meant to lie over the lines', async () => {
    const { html, css } = buildInvoiceHtml({ ...invoice('invoice', 3), status: 'draft' }, { name: 'Регал ООД' } as any, { companyName: 'СИМИД ООД' } as any, undefined, { locale: 'bg' })
    expect(await evaluateRenderedPage<string[]>(html, { css }, FIXED)).toEqual(['draft-watermark'])
  }, RENDER_TIMEOUT)
})
