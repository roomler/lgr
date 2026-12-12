import { describe, it, expect } from 'bun:test'
import { deflateSync } from 'node:zlib'
import { evaluateRenderedPage } from 'reporting/pdf/base.pdf'
import { LOGO_BOX_MM } from 'reporting/pdf/logo'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { buildCompanionHtml } from 'reporting/pdf/companion-doc.pdf'
import { buildStockMovementHtml } from 'reporting/pdf/stock-movement.pdf'
import { buildListHtml } from 'reporting/pdf/invoicing-list.pdf'
import { buildReportHtml } from 'reporting/pdf/report.pdf'
import { buildCashAggHtml } from 'reporting/pdf/cash-agg.pdf'

/**
 * The letterhead as Chrome prints it, on every document that carries one: one and a half times the
 * width and the height it printed at until 2026-12-06 (that day it was doubled, then set to 75% of
 * that). The box is `LOGO_BOX_MM` (`reporting/pdf/logo.ts`). A logo fills it in its tighter
 * direction with its proportions kept, and one smaller than the box prints at its own size.
 *
 * Measured on the page, every stylesheet applied, because a form's own CSS could outrank the shared
 * rule: the box in `LOGO_CSS` proves nothing about a form that overrides it.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const RENDER_TIMEOUT = 120_000
/** CSS pixels are 1/96 in. */
const MM_PER_PX = 25.4 / 96

// ── Images: a real PNG of a given size, which Chrome decodes (it checks every chunk's CRC) ──────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A grey PNG of `width` x `height` pixels, as the data URI a form receives for an uploaded logo. */
function pngDataUri(width: number, height: number): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // greyscale
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 0x80)]) // filter byte, then the pixels
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

// ── Every document that prints a letterhead ──────────────────────────────────────────────────

type Built = { html: string; css: string }

const FORMS: Record<string, (logo?: string) => Built> = {
  invoice: logo => buildInvoiceHtml(
    {
      invoiceNumber: 'INV-2026-00001', type: 'invoice', direction: 'outgoing', status: 'sent',
      issueDate: new Date('2026-12-06'), currency: 'EUR', subtotal: 123, taxTotal: 24.6, total: 147.6,
      lines: [{ description: 'Болт М10х40 - DIN 931 - 8.8 - ZN', unit: 'pcs', quantity: 3, unitPrice: 41, taxRate: 20, lineTotal: 147.6 }],
    } as any,
    { name: 'ПРОБА ООД', logo } as any,
    { companyName: 'ТЕСТ ТЕХНИК АД' } as any,
    undefined,
    { locale: 'bg', copyMark: 'original' },
  ),
  certificate: logo => buildCompanionHtml({
    kind: 'certificate', number: 'CERT-2026-00001', date: new Date('2026-12-06'),
    recipient: { name: 'ТЕСТ ТЕХНИК АД' }, supplier: { name: 'ПРОБА ООД' },
    lines: [{ name: 'Болт М10х40 - DIN 931 - 8.8 - ZN', unit: 'pcs', quantity: 3 }],
    sourceDocs: [], locale: 'bg', logo,
  }),
  stockMovement: logo => buildStockMovementHtml({
    number: 'SM-2026-00001', date: '2026-12-06T00:00:00.000Z', type: 'transfer',
    from: { name: 'Основен склад' }, to: { name: 'Обект' },
    lines: [{ name: 'Болт М10х40 - DIN 931 - 8.8 - ZN', unit: 'pcs', quantity: 3 }],
    locale: 'bg', logo,
  }),
  // A bill's receipt, printed with a price (2026-12-10: the one stock document).
  stockReceipt: logo => buildStockMovementHtml({
    number: 'SM-2026-00001', date: new Date('2026-12-06'), type: 'receipt', to: { name: 'Основен склад' },
    document: { kind: 'bill', number: 'BILL-2026-00001', date: new Date('2026-12-06') },
    lines: [{ name: 'Болт М10х40 - DIN 931 - 8.8 - ZN', unit: 'pcs', quantity: 3, unitPrices: [41] }],
    prices: [{ kind: 'tier', tier: 'Цена на едро' }], currencies: ['EUR'], locale: 'bg', logo,
  }),
  invoiceList: logo => buildListHtml({ title: 'Продажби', orgName: 'ПРОБА ООД', mode: 'compact', rows: [], logo } as any),
  report: logo => buildReportHtml({
    title: 'Продажби — документи', orgName: 'ПРОБА ООД', locale: 'bg', logo,
    columns: [{ key: 'n', header: 'Документ', type: 'text' }], rows: [{ n: 'INV-2026-00001' }],
  } as any),
  cashSales: logo => buildCashAggHtml({ title: 'Касови продажби', orgName: 'ПРОБА ООД', locale: 'bg', sections: [], logo } as any),
}

interface Measured {
  width: number
  height: number
  natural: { width: number; height: number }
  /** Where the title starts against the logo's top edge: 0 when both start the line. */
  titleTopOffset: number
  /** The room between the logo's right edge and the title's column; negative would be an overlap. */
  titleClearance: number
  /** The title's column centre against the line's (the page's, between the margins). */
  titleOffCentre: number
  /** The number/date block's top against the line's top, and its right edge against the line's. */
  metaTopOffset: number
  metaRightOffset: number
}

/** The logo's box, and where the title and the number/date block sit on the logo's line, in px. */
const MEASURE = `(() => {
  const img = document.querySelector('img.org-logo')
  const line = document.querySelector('.title-row')
  if (!img || !line) return null
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } }
  return { logo: box(img), line: box(line), title: box(line.querySelector('.doc-title')), meta: box(line.querySelector('table.meta')),
    natural: { width: img.naturalWidth, height: img.naturalHeight } }
})()`

/** A4 portrait between the margins, so the screen layout is the printed one. */
const PRINTED_WIDTH = 'body { width: 174mm !important; }'

async function measure(doc: Built): Promise<Measured> {
  const m: any = await evaluateRenderedPage(doc.html, { css: `${doc.css}\n${PRINTED_WIDTH}` }, MEASURE)
  expect(m).not.toBeNull()
  const mm = (px: number) => px * MM_PER_PX
  return {
    width: mm(m.logo.right - m.logo.left),
    height: mm(m.logo.bottom - m.logo.top),
    natural: m.natural,
    titleTopOffset: mm(m.title.top - m.logo.top),
    titleClearance: mm(m.title.left - m.logo.right),
    titleOffCentre: mm((m.title.left + m.title.right) / 2 - (m.line.left + m.line.right) / 2),
    metaTopOffset: mm(m.meta.top - m.line.top),
    metaRightOffset: mm(m.meta.right - m.line.right),
  }
}

/**
 * The owner's line (2026-12-09): the logo at the left edge, the title centred on the page and clear of the logo, the
 * number/date block at the right edge, all three from the top of the line.
 */
function expectOneTitleLine(m: Measured) {
  expect(Math.abs(m.titleTopOffset)).toBeLessThan(0.5)
  expect(m.titleClearance).toBeGreaterThan(2.5)
  expect(Math.abs(m.titleOffCentre)).toBeLessThan(0.5)
  expect(Math.abs(m.metaTopOffset)).toBeLessThan(1)
  expect(Math.abs(m.metaRightOffset)).toBeLessThan(0.5)
}

/** How much larger than until 2026-12-06 the letterhead prints, each way: twice, then 75% of that. */
const SCALE = 2 * 0.75

describe('the printed letterhead box', () => {
  it('is 67.5 x 25.5 mm: 75% of the 90 x 34 mm it was doubled to, 1.5 times the 45 x 17 mm before that, each way', () => {
    expect(LOGO_BOX_MM).toEqual({ width: 0.75 * 90, height: 0.75 * 34 })
    expect(LOGO_BOX_MM).toEqual({ width: SCALE * 45, height: SCALE * 17 })
  })
})

describe('every document prints the letterhead at 1.5 times its old width and height, as Chrome prints it', () => {
  // The bundled logo is 480 x 197 px: bounded by the height, it printed at 41.4 x 17 mm.
  const OLD = { width: 17 * 480 / 197, height: 17 }

  for (const [form, build] of Object.entries(FORMS)) {
    it(`${form}: the bundled logo at ${(SCALE * OLD.width).toFixed(1)} x ${SCALE * OLD.height} mm, on the title's line`, async () => {
      const m = await measure(build(undefined))
      expect(m.natural).toEqual({ width: 480, height: 197 })
      if (form === 'certificate') {
        // Beside a title word wider than the room a centred title has („СЪОТВЕТСТВИЕ", 15pt bold) a logo wider than
        // 27% of the line gives way, never the page (`LOGO_CSS`). By how much is the font's width of that word
        // (61.3 mm here on Windows, 59.6 mm on Linux): never below its column's floor, 27% of the 174 mm line, and
        // its proportions kept.
        expect(m.width).toBeLessThanOrEqual(SCALE * OLD.width + 0.05)
        expect(m.width).toBeGreaterThanOrEqual(0.27 * 174 - 0.05)
        expect(m.height / m.width).toBeCloseTo(197 / 480, 2)
      } else {
        expect(m.height).toBeCloseTo(SCALE * OLD.height, 1)
        expect(m.width).toBeCloseTo(SCALE * OLD.width, 1)
      }
      // Its own line until 2026-12-09; the title's since, and nothing prints over it.
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)
  }
})

describe('the live shops\' logo shape (1374 x 854 px) on every document: its full 41.0 x 25.5 mm, on the title\'s line', () => {
  // Narrower than 27% of the line, so it never gives way, whatever the title.
  for (const [form, build] of Object.entries(FORMS)) {
    it(form, async () => {
      const m = await measure(build(pngDataUri(1374, 854)))
      expect(m.height).toBeCloseTo(LOGO_BOX_MM.height, 1)
      expect(m.width).toBeCloseTo(LOGO_BOX_MM.height * 1374 / 854, 1)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)
  }
})

describe('an uploaded logo: the box bounds it, its proportions kept, and a small one is never blown up', () => {
  // Two families of stylesheet: the document forms and the house style of the lists and reports.
  for (const form of ['invoice', 'invoiceList']) {
    it(`${form}: a wide logo is bounded by the width, at 1.5 times its old 45 x 7.5 mm`, async () => {
      const m = await measure(FORMS[form]!(pngDataUri(1200, 200)))
      expect(m.width).toBeCloseTo(SCALE * 45, 1)
      expect(m.height).toBeCloseTo(SCALE * 7.5, 1)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)

    it(`${form}: the REGAL shops' logo (1374 x 854 px) is bounded by the height, at 41.0 x 25.5 mm`, async () => {
      const m = await measure(FORMS[form]!(pngDataUri(1374, 854)))
      expect(m.natural).toEqual({ width: 1374, height: 854 })
      expect(m.height).toBeCloseTo(LOGO_BOX_MM.height, 1)
      expect(m.width).toBeCloseTo(LOGO_BOX_MM.height * 1374 / 854, 1)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)

    it(`${form}: a logo smaller than the box prints at its own size (its pixels at 96 dpi), as it did`, async () => {
      const m = await measure(FORMS[form]!(pngDataUri(120, 40)))
      expect(m.width).toBeCloseTo(120 * MM_PER_PX, 1)
      expect(m.height).toBeCloseTo(40 * MM_PER_PX, 1)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)
  }
})
