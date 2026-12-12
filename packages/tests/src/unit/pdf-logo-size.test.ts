import { describe, it, expect } from 'bun:test'
import { deflateSync, inflateSync } from 'node:zlib'
import { evaluateRenderedPage, onRenderedPage, printedBodyWidthPx } from 'reporting/pdf/base.pdf'
import { LOGO_BOX_MM, LOGO_CSS, logoTitleRow } from 'reporting/pdf/logo'
import { fitLetterheads, LOGO_INK_MIN, type LetterheadFit } from 'reporting/pdf/letterhead-fit'
import { pageMargin } from 'reporting/pdf/page-margins'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { buildCompanionHtml } from 'reporting/pdf/companion-doc.pdf'
import { buildStockMovementHtml } from 'reporting/pdf/stock-movement.pdf'
import { buildListHtml } from 'reporting/pdf/invoicing-list.pdf'
import { buildReportHtml } from 'reporting/pdf/report.pdf'
import { buildCashAggHtml } from 'reporting/pdf/cash-agg.pdf'

/**
 * The letterhead as Chrome prints it, on every document that carries one (owner, 2026-12-12): as tall as the title
 * beside it. Its lowest visible pixel is level with the lowest ink of the title block's last line, its top at the top
 * of the line, its proportions kept, never larger than `LOGO_BOX_MM`; a transparent or white margin in the file does
 * not count (`reporting/pdf/letterhead-fit.ts`).
 *
 * Measured as pixels, not as boxes: the title's line is photographed at 300 dpi in the Chrome that laid it out, and
 * the lowest row with ink under the logo is compared with the lowest under the title. A screen photograph is not the
 * PDF (its glyphs are hinted, its boxes snapped to whole pixels), so it is held within `ROWS_300DPI`; the printed PDF,
 * rasterized by poppler at 300 dpi, was within 1 px on every kind (the pull request's table).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const RENDER_TIMEOUT = 120_000
/** CSS pixels are 1/96 in. */
const MM_PER_PX = 25.4 / 96
const DPI = 300
const DEVICE_SCALE = DPI / 96
/**
 * How far apart the two lowest rows may be in the photograph, in pixels at 300 dpi (0.25 mm). Measured 0 to 2 on
 * Windows Chrome (the logo's edge is snapped to a whole pixel, a glyph's is antialiased); a logo that is not cropped
 * or not sized is tens of rows off.
 */
const ROWS_300DPI = 3

// ── Images: real PNGs, which Chrome decodes (it checks every chunk's CRC) ───────────────────────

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

function png(width: number, height: number, colourType: 0 | 6, rows: Buffer[]): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = colourType
  const file = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows.map(row => Buffer.concat([Buffer.from([0]), row]))))),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${file.toString('base64')}`
}

/** A grey PNG of `width` x `height` pixels, every pixel visible: as the data URI a form receives for an uploaded logo. */
function greyLogo(width: number, height: number): string {
  return png(width, height, 0, Array.from({ length: height }, () => Buffer.alloc(width, 0x80)))
}

/**
 * Shaped like the live shops' logo: 1374 x 854 px, orange, a band with a swoosh running below it, and a margin all
 * round that prints nothing (150 rows above, 62 below): transparent, or white on an opaque file. Edges antialiased.
 */
const SHOPS_LIKE = { width: 1374, height: 854, visible: { x: 60, y: 150, width: 1240, height: 641 } }
function shopsLikeLogo(margin: 'transparent' | 'white'): string {
  const inEllipse = (x: number, y: number, cx: number, cy: number, rx: number, ry: number) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1
  const ink = (x: number, y: number) => (x >= 60 && x <= 1300 && y >= 250 && y <= 560)
    || (inEllipse(x, y, 700, 470, 260, 320) && !inEllipse(x, y, 760, 470, 230, 300))
    || inEllipse(x, y, 640, 690, 170, 101)
  const [r, g, b] = [232, 119, 34]
  const rows: Buffer[] = []
  for (let y = 0; y < SHOPS_LIKE.height; y++) {
    const row = Buffer.alloc(SHOPS_LIKE.width * 4)
    for (let x = 0; x < SHOPS_LIKE.width; x++) {
      let hit = 0
      for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) if (ink(x + (sx + 0.5) / 2, y + (sy + 0.5) / 2)) hit++
      const a = hit / 4
      const px = margin === 'white'
        ? [r * a + 255 * (1 - a), g * a + 255 * (1 - a), b * a + 255 * (1 - a), 255]
        : [r, g, b, 255 * a]
      row.set(px.map(Math.round), x * 4)
    }
    rows.push(row)
  }
  return png(SHOPS_LIKE.width, SHOPS_LIKE.height, 6, rows)
}

const SHOPS_TRANSPARENT = shopsLikeLogo('transparent')
const SHOPS_WHITE = shopsLikeLogo('white')

// ── A photograph of the title's line, as pixels ─────────────────────────────────────────────

/** The pixels of a PNG Chrome wrote (8-bit RGB or RGBA, not interlaced). */
function decodePng(file: Buffer): { width: number; height: number; channels: number; data: Buffer } {
  let at = 8
  let width = 0
  let height = 0
  let colourType = 0
  const idat: Buffer[] = []
  while (at < file.length) {
    const length = file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    const data = file.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      colourType = data[9]!
    } else if (type === 'IDAT') idat.push(data)
    at += 12 + length
  }
  const channels = colourType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x]!
      const a = x >= channels ? out[y * stride + x - channels]! : 0
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0
      const c = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels]! : 0
      const p = a + b - c
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c
      out[y * stride + x] = (v + [0, a, b, (a + b) >> 1, paeth][filter]!) & 0xff
    }
  }
  return { width, height, channels, data: out }
}

/**
 * The first and the last row with ink in columns [x0, x1): a pixel the paper shows `LOGO_INK_MIN` darker. The
 * photograph's background is transparent: a pixel is laid on white paper by its alpha.
 */
function inkRows(img: ReturnType<typeof decodePng>, x0: number, x1: number): { first: number; last: number } {
  let first = -1
  let last = -1
  for (let y = 0; y < img.height; y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x1); x++) {
      const i = (y * img.width + x) * img.channels
      const alpha = img.channels === 4 ? img.data[i + 3]! / 255 : 1
      if ((255 - Math.min(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!)) * alpha > LOGO_INK_MIN) {
        if (first < 0) first = y
        last = y
        break
      }
    }
  }
  return { first, last }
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

interface Box { top: number; bottom: number; left: number; right: number }

interface Measured {
  /** What the fit did on each title line of the page. */
  fits: (LetterheadFit | null)[]
  /** The printed logo (its visible part), mm. */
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
  /** The photograph at 300 dpi: rows with ink under the logo and under the title, and the line's top row. */
  rows: { logo: { first: number; last: number }; title: { first: number; last: number }; lineTop: number; height: number }
  /** The page's body is no wider than the page. */
  overflow: number
}

/** The first title line's logo, title and number block, and the page's width against its body's, in px. */
const BOXES = `(() => {
  const line = document.querySelector('.title-row')
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } }
  const crop = line && line.querySelector('.org-logo-crop')
  const img = line && line.querySelector('img.org-logo')
  if (!line || !crop || !img) return null
  return { line: box(line), crop: box(crop), title: box(line.querySelector('.title-row-title')),
    heading: box(line.querySelector('.doc-title')), meta: box(line.querySelector('table.meta')),
    natural: { width: img.naturalWidth, height: img.naturalHeight },
    overflow: Math.max(line.scrollWidth - line.clientWidth, document.body.scrollWidth - document.body.clientWidth) }
})()`

/** A4 portrait between the margins, so the screen layout is the printed one. */
const PRINTED_WIDTH = 'body { width: 174mm !important; }'

async function measure(doc: Built): Promise<Measured> {
  const m = await onRenderedPage(doc.html, { css: `${doc.css}\n${PRINTED_WIDTH}` }, async (page) => {
    // As the print runs it (`base.pdf.ts`), at the width the stylesheet above sets.
    const fits = await fitLetterheads(page, null)
    const boxes: any = await page.evaluate(BOXES)
    if (!boxes) return null
    // Paper: a page with no background of its own is photographed black.
    await page.evaluate('document.documentElement.style.background = "#fff"')
    await page.setViewport({ width: 800, height: 600, deviceScaleFactor: DEVICE_SCALE })
    const clip = { x: boxes.line.left, y: boxes.line.top, width: boxes.line.right - boxes.line.left, height: boxes.line.bottom - boxes.line.top + 2 }
    const shot = decodePng(Buffer.from(await page.screenshot({ type: 'png', clip, captureBeyondViewport: true })))
    const cols = (b: Box) => [Math.round((b.left - clip.x) * DEVICE_SCALE), Math.round((b.right - clip.x) * DEVICE_SCALE)] as const
    return {
      fits,
      boxes,
      rows: {
        logo: inkRows(shot, ...cols(boxes.crop)),
        title: inkRows(shot, ...cols(boxes.title)),
        lineTop: 0,
        height: shot.height,
      },
    }
  })
  expect(m).not.toBeNull()
  const { boxes } = m!
  const mm = (px: number) => px * MM_PER_PX
  return {
    fits: m!.fits,
    width: mm(boxes.crop.right - boxes.crop.left),
    height: mm(boxes.crop.bottom - boxes.crop.top),
    natural: boxes.natural,
    titleTopOffset: mm(boxes.heading.top - boxes.crop.top),
    titleClearance: mm(boxes.title.left - boxes.crop.right),
    titleOffCentre: mm((boxes.title.left + boxes.title.right) / 2 - (boxes.line.left + boxes.line.right) / 2),
    metaTopOffset: mm(boxes.meta.top - boxes.line.top),
    metaRightOffset: mm(boxes.meta.right - boxes.line.right),
    rows: m!.rows,
    overflow: boxes.overflow,
  }
}

/**
 * The owner's line (2026-12-09): the logo at the left edge, the title centred on the page and clear of the logo, the
 * number/date block at the right edge, all three from the top of the line; and nothing on it wider than the page.
 */
function expectOneTitleLine(m: Measured) {
  expect(Math.abs(m.titleTopOffset)).toBeLessThan(0.5)
  expect(m.titleClearance).toBeGreaterThan(2.5)
  expect(Math.abs(m.titleOffCentre)).toBeLessThan(0.5)
  expect(Math.abs(m.metaTopOffset)).toBeLessThan(1)
  expect(Math.abs(m.metaRightOffset)).toBeLessThan(0.5)
  expect(m.overflow).toBeLessThanOrEqual(0.5)
}

/** The 2026-12-12 rule: the logo's lowest ink level with the title's, its visible top at the line's top. */
function expectAsTallAsTheTitle(m: Measured) {
  // Paper shows above the title's ink and below it, so the photograph is not ink all over.
  expect(m.rows.title.first).toBeGreaterThan(0)
  expect(m.rows.title.last).toBeLessThan(m.rows.height - 1)
  expect(m.rows.logo.last).toBeGreaterThan(0)
  expect(Math.abs(m.rows.logo.last - m.rows.title.last)).toBeLessThanOrEqual(ROWS_300DPI)
  expect(m.rows.logo.first).toBeLessThanOrEqual(m.rows.lineTop + ROWS_300DPI)
  expect(m.width).toBeLessThanOrEqual(LOGO_BOX_MM.width + 0.01)
  expect(m.height).toBeLessThanOrEqual(LOGO_BOX_MM.height + 0.01)
}

describe('the printed letterhead box', () => {
  it('is 67.5 x 25.5 mm: 75% of the 90 x 34 mm it was doubled to, 1.5 times the 45 x 17 mm before that, each way', () => {
    expect(LOGO_BOX_MM).toEqual({ width: 0.75 * 90, height: 0.75 * 34 })
    expect(LOGO_BOX_MM).toEqual({ width: 1.5 * 45, height: 1.5 * 17 })
  })

  it('is measured at the width the page prints at: A4 less the side margins', () => {
    expect(printedBodyWidthPx({ margin: pageMargin('8mm', '14mm') }) * MM_PER_PX).toBeCloseTo(174, 6)
    expect(printedBodyWidthPx({ landscape: true, margin: pageMargin('8mm', '14mm') }) * MM_PER_PX).toBeCloseTo(261, 6)
    expect(printedBodyWidthPx({ margin: { top: '0', bottom: '0', left: '12mm', right: '0.5in' } }) * MM_PER_PX).toBeCloseTo(210 - 12 - 12.7, 6)
    expect(printedBodyWidthPx({ margin: { top: '0', bottom: '0', left: '10px', right: '20' } })).toBeCloseTo(210 / MM_PER_PX - 30, 6)
  })
})

describe('the letterhead is as tall as the title beside it, on every document (owner, 2026-12-12)', () => {
  for (const [form, build] of Object.entries(FORMS)) {
    it(`${form}: the bundled logo (480 x 197 px), its proportions kept`, async () => {
      const m = await measure(build(undefined))
      expect(m.natural).toEqual({ width: 480, height: 197 })
      const fit = m.fits[0]!
      expect(fit.bounded).toBeNull()
      expect(m.width / m.height).toBeCloseTo(fit.visible.width / fit.visible.height, 2)
      expectAsTallAsTheTitle(m)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)

    it(`${form}: the shops' logo shape (1374 x 854 px), its transparent margin cropped`, async () => {
      const m = await measure(build(SHOPS_TRANSPARENT))
      const fit = m.fits[0]!
      expect(fit.visible).toEqual({ ...SHOPS_LIKE.visible, naturalWidth: SHOPS_LIKE.width, naturalHeight: SHOPS_LIKE.height })
      expect(fit.bounded).toBeNull()
      expect(m.width / m.height).toBeCloseTo(SHOPS_LIKE.visible.width / SHOPS_LIKE.visible.height, 2)
      expectAsTallAsTheTitle(m)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)
  }
})

describe('an uploaded logo', () => {
  it('a white margin counts as a transparent one: the visible part is what aligns', async () => {
    const white = await measure(FORMS.invoice!(SHOPS_WHITE))
    const clear = await measure(FORMS.invoice!(SHOPS_TRANSPARENT))
    expect(white.fits[0]!.visible).toEqual(clear.fits[0]!.visible)
    expect(white.height).toBeCloseTo(clear.height, 2)
    expectAsTallAsTheTitle(white)
  }, RENDER_TIMEOUT)

  it('a logo of more than 4 million pixels is scanned scaled down: its visible part rounded outwards, never in', async () => {
    // 3000 x 2000 px, grey above a white margin of 500 rows.
    const rows = Array.from({ length: 2000 }, (_, y) => Buffer.alloc(3000, y < 1500 ? 0x80 : 0xff))
    const m = await measure(FORMS.invoice!(png(3000, 2000, 0, rows)))
    const visible = m.fits[0]!.visible
    expect(visible.width).toBe(3000)
    expect(visible.height).toBeGreaterThanOrEqual(1500)
    expect(visible.height).toBeLessThanOrEqual(1502)
    expectAsTallAsTheTitle(m)
  }, RENDER_TIMEOUT)

  it('a line with no title text is left as the box prints it, never collapsed', async () => {
    const page = logoTitleRow({ logo: undefined, title: '<div class="doc-title"> </div>', meta: '<table class="meta"></table>' })!
    const seen = await onRenderedPage(page, { css: `${LOGO_CSS}\n${PRINTED_WIDTH}` }, async (p) => ({
      fits: await fitLetterheads(p, null),
      height: await p.evaluate('document.querySelector("img.org-logo").getBoundingClientRect().height'),
      cropped: await p.evaluate('!!document.querySelector(".org-logo-crop")'),
    }))
    expect(seen.fits).toEqual([null])
    expect(seen.cropped).toBe(false)
    expect(seen.height * MM_PER_PX).toBeCloseTo(LOGO_BOX_MM.height, 1)
  }, RENDER_TIMEOUT)

  for (const form of ['invoice', 'invoiceList']) {
    it(`${form}: a logo smaller than the title grows to it`, async () => {
      const m = await measure(FORMS[form]!(greyLogo(120, 30)))
      expect(m.height).toBeGreaterThan(30 * MM_PER_PX)
      expectAsTallAsTheTitle(m)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)

    it(`${form}: a logo too wide for the box at the title's height is bounded by the box's width`, async () => {
      const m = await measure(FORMS[form]!(greyLogo(2400, 200)))
      expect(m.fits[0]!.bounded).toBe('box')
      expect(m.width).toBeCloseTo(LOGO_BOX_MM.width, 1)
      expect(m.height).toBeCloseTo(LOGO_BOX_MM.width * 200 / 2400, 1)
      expect(m.rows.logo.last).toBeLessThan(m.rows.title.last)
      expectOneTitleLine(m)
    }, RENDER_TIMEOUT)
  }

  // „KONFORMITÄTSERKLÄRUNG" at 15pt bold, one word, beside a logo twelve times as wide as tall (the box's width).
  const germanCertificate = () => buildCompanionHtml({
    kind: 'certificate', number: 'CERT-2026-00001', date: new Date('2026-12-06'),
    recipient: { name: 'TEST AG' }, supplier: { name: 'PROBE GMBH' },
    lines: [{ name: 'Schraube M10x40', unit: 'pcs', quantity: 3 }], sourceDocs: [], locale: 'de', logo: greyLogo(2400, 200),
  })

  /**
   * The line gave the logo only what it had to: the logo gave way to its column (at most 27% of the 174 mm line, its
   * floor in `LOGO_CSS` when it is wider), fills it (the title one gap from it), its proportions kept; and nothing on
   * the line reaches past the page's edge.
   */
  function expectGaveWay(m: Measured) {
    expect(m.fits[0]!.bounded).toBe('column')
    expect(m.width).toBeLessThanOrEqual(0.27 * 174 + 0.05)
    expect(m.height / m.width).toBeCloseTo(200 / 2400, 2)
    expect(m.rows.logo.last).toBeLessThan(m.rows.title.last)
    // With the logo's column at its floor the title sits a little off the centre, as beside a number block wider than
    // its half.
    expect(m.titleClearance).toBeGreaterThan(2.5)
    expect(m.titleClearance).toBeLessThan(3.5)
    expect(Math.abs(m.metaRightOffset)).toBeLessThan(0.5)
    expect(m.overflow).toBeLessThanOrEqual(0.5)
  }

  it('beside a title word wider than a centred title\'s room, a logo wider than 27% of the line gives way, never the page', async () => {
    expectGaveWay(await measure(germanCertificate()))
  }, RENDER_TIMEOUT)

  it('beside that word set in a wider font, the logo gives way further, never the page', async () => {
    // Linux Chrome sets the line in DejaVu Sans, wider than Windows' Arial: there the title's word, the number block's
    // widest value and the logo at 27% of the line need more than the line. Verdana (DejaVu Sans where there is no
    // Verdana) stands in for any font wider than the one the line was tried in.
    const doc = germanCertificate()
    const wider = 'div.title-row, div.title-row * { font-family: Verdana, "DejaVu Sans", sans-serif !important; }'
    const m = await measure({ html: doc.html, css: `${doc.css}\n${wider}` })
    expect(m.width).toBeLessThan(0.27 * 174 - 0.5)
    expectGaveWay(m)
  }, RENDER_TIMEOUT)

  it('the unmarked copy of an invoice printed twice has the original\'s logo: its blank mark line counts to its baseline', async () => {
    const doc = buildInvoiceHtml(
      {
        invoiceNumber: 'INV-2026-00001', type: 'invoice', direction: 'outgoing', status: 'sent',
        issueDate: new Date('2026-12-06'), currency: 'EUR', subtotal: 123, taxTotal: 24.6, total: 147.6,
        lines: [{ description: 'Болт', unit: 'pcs', quantity: 3, unitPrice: 41, taxRate: 20, lineTotal: 147.6 }],
      } as any,
      { name: 'ПРОБА ООД' } as any, { companyName: 'ТЕСТ ТЕХНИК АД' } as any, undefined, { locale: 'bg' },
    )
    const fits = await evaluateRenderedPage<number[]>(doc.html, { css: `${doc.css}\n${PRINTED_WIDTH}` },
      '[...document.querySelectorAll(".org-logo-crop")].map((c) => c.getBoundingClientRect().height)')
    expect(fits).toHaveLength(2)
    // „ОРИГИНАЛ" reaches a hair below its baseline (the round О); the blank line, nothing.
    expect(Math.abs(fits[0]! - fits[1]!)).toBeLessThan(0.5)
  }, RENDER_TIMEOUT)
})
