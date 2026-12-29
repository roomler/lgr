import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { buildCompanionHtml, type CompanionDocData } from 'reporting/pdf/companion-doc.pdf'
import { generateCompanionDocXLSX } from 'reporting/excel/companion-doc.excel'

/**
 * FR-25a §3.5 / §3.7: what a printed document says of its two parties beyond their names and numbers: the place of
 * issue (`Org.placeOfIssue`, the fallback of the document's own `placeOfTransaction`). The МОЛ (`Org.representative`,
 * `Contact.representative`) printed from FR-25a until the owner withdrew it on 2026-12-12: no document prints it.
 *
 * ⚠ Printed documents are legal paperwork. A document whose org and contact set none of these must print EXACTLY as
 * before, byte for byte. The hashes in `BEFORE` were taken from the renderers before FR-25a touched them, over a
 * matrix of the documents they print (a sales invoice and its copy, a bill, a note, a draft proforma, a cash sale,
 * both companions, in all four languages between them). A deliberate change to one of these forms updates its hash
 * here, in the same commit: the failure prints the new one.
 *
 * Fake data only.
 */

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

const ORG = {
  name: 'ПРИМЕР ТЕСТ ООД',
  taxNumber: '000000017',
  vatNumber: 'BG000000017',
  phone: '+359 000 000 000',
  website: 'example.test',
  logo: 'data:image/png;base64,AAAA',
  addresses: [{ type: 'billing', street: 'ул. Тестова 1', city: 'Тестоград', postalCode: '1000', country: 'BG', isDefault: true }],
  bankDetails: [{ bankName: 'Тестова банка', iban: 'BG00TEST00000000000000', swift: 'TESTBGSF', currency: 'EUR', isDefault: true }],
}

const CONTACT = {
  companyName: 'КЛИЕНТ ПРОБА ЕООД',
  taxNumber: '000000025',
  vatNumber: 'BG000000025',
  addresses: [{ type: 'billing', street: 'бул. Пробен 2', city: 'Пробоград', country: 'BG', isDefault: true }],
}

const LINES = [
  { description: 'Болт тестов М8', quantity: 10, unit: 'pcs', unitPrice: 1.5, taxRate: 20, lineTotal: 15 },
  { description: 'Шайба проба', quantity: 2.5, unit: 'kg', unitPrice: 4, discount: 1, taxRate: 20, lineTotal: 9 },
]

const BASE = {
  invoiceNumber: 'INV-2026-00001',
  issueDate: new Date('2026-03-21T10:00:00Z'),
  currency: 'EUR',
  subtotal: 24,
  taxTotal: 4.8,
  total: 28.8,
  lines: LINES,
  paymentMethod: 'bank_transfer',
  preparedBy: 'Оператор Тест',
  notes: 'Словом : двадесет и осем евро и 80 цента, Данъчна основа 24.00 €\nДоставка до обекта',
}

/** The documents the invoice form prints, each with the locale it is printed in. */
const INVOICES: Record<string, { invoice: Record<string, unknown>; locale: string }> = {
  'sales invoice, with its place (bg)': { invoice: { type: 'invoice', direction: 'outgoing', status: 'sent', placeOfTransaction: 'Тестоград' }, locale: 'bg' },
  'sales invoice, no place (en)': { invoice: { type: 'invoice', direction: 'outgoing', status: 'paid' }, locale: 'en' },
  'bill (bg)': { invoice: { type: 'invoice', direction: 'incoming', status: 'received', invoiceNumber: 'BILL-2026-00003' }, locale: 'bg' },
  'credit note (de)': {
    invoice: { type: 'credit_note', direction: 'outgoing', status: 'sent', invoiceNumber: 'CN-2026-00002', placeOfTransaction: 'Пробоград', relatedInvoiceRef: { number: 'INV-2026-00001', issueDate: new Date('2026-03-01T10:00:00Z') } },
    locale: 'de',
  },
  'draft proforma (mk)': { invoice: { type: 'proforma', direction: 'outgoing', status: 'draft', invoiceNumber: 'DRF-PRF-2026-00004' }, locale: 'mk' },
  'cash sale (bg)': { invoice: { type: 'cash_sale', direction: 'outgoing', status: 'paid', invoiceNumber: 'CS-2026-00005', paymentMethod: 'cash', register: { unp: 'TS000001-0001-0000001' } }, locale: 'bg' },
}

function invoiceHtml(name: string, org: Record<string, unknown> = ORG, contact: Record<string, unknown> = CONTACT, invoice: Record<string, unknown> = {}) {
  const fx = INVOICES[name]
  const out = buildInvoiceHtml({ ...BASE, ...fx.invoice, ...invoice } as any, org as any, contact as any, undefined, {
    locale: fx.locale,
    footerText: 'тел.: +359 000 000 000   example.test',
  })
  return `${out.css}\n${out.html}`
}

function companion(kind: CompanionDocData['kind'], locale: string, parties: { recipient?: object; supplier?: object } = {}): CompanionDocData {
  return {
    kind,
    number: kind === 'certificate' ? 'CERT-2026-00007' : 'PPP-2026-00011',
    date: new Date('2026-08-07T10:00:00Z'),
    recipient: { name: 'КЛИЕНТ ПРОБА ЕООД', city: 'Пробоград', address: 'бул. Пробен 2', taxId: '000000025', ...parties.recipient },
    supplier: { name: 'ПРИМЕР ТЕСТ ООД', city: 'Тестоград', address: 'ул. Тестова 1', taxId: '000000017', ...parties.supplier },
    lines: [{ name: 'Болт тестов М8', unit: 'pcs', quantity: 10 }, { name: 'Шайба проба', unit: 'kg', quantity: 2.5, note: 'серт. 1' }],
    sourceDocs: [{ label: 'Фактура', number: 'INV-2026-00001', date: new Date('2026-08-07T10:00:00Z') }],
    additionalInfo: 'Доставка до обекта',
    preparedBy: 'Оператор Тест, 1111',
    logo: 'data:image/png;base64,AAAA',
    footerText: 'тел.: +359 000 000 000   example.test',
    locale,
  }
}

const COMPANIONS: Record<string, [CompanionDocData['kind'], string]> = {
  'certificate (bg)': ['certificate', 'bg'],
  'handover protocol (en)': ['ppprotocol', 'en'],
}

function companionHtml(name: string, parties?: { recipient?: object; supplier?: object }) {
  const [kind, locale] = COMPANIONS[name]
  const out = buildCompanionHtml(companion(kind, locale, parties))
  return `${out.css}\n${out.html}`
}

/** The worksheet's cells as text: the file itself carries its creation time. */
async function companionSheet(name: string, parties?: { recipient?: object; supplier?: object }) {
  const [kind, locale] = COMPANIONS[name]
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await generateCompanionDocXLSX(companion(kind, locale, parties)) as any)
  const rows: string[] = []
  wb.worksheets[0].eachRow({ includeEmpty: true }, (row, n) => {
    rows.push(`${n}: ${JSON.stringify((row.values as any[]).slice(1))}`)
  })
  return rows.join('\n')
}

/**
 * Taken from the renderers at f846390d, before FR-25a (the same under any time zone: every date is at 10:00 UTC).
 *
 * The eight forms were re-taken twice on 2026-12-06, each time for the letterhead box (`LOGO_BOX_MM`,
 * `reporting/pdf/logo.ts`), and each time that box was the only difference.
 * - It doubled to 90 x 34 mm. With the old `max-height: 17mm; max-width: 45mm` put back, every form hashed to its
 *   f846390d value again. Those were, in this order: ec49551d…, 92549c5a…, 99d74a3a…, c9f56734…, 5f7d3ea7…,
 *   9f57f059…, fe77da93…, 073f57cd….
 * - It then went to 75% of that, 67.5 x 25.5 mm. With 90 x 34 mm put back, every form hashed to its value from the
 *   doubling again: 71bd26a7…, cb308c72…, 3582cb24…, f08d621b…, ba7f34c1…, d73d3dd2…, 1b8f0ac7…, 9bdee015….
 * The worksheets print no letterhead and keep their hashes.
 *
 * The six invoice forms were re-taken on 2026-12-07, when a unit price went to four decimals (`1.5000`, `4.0000`).
 * With `1.50` and `4.00` put back in their cells, every form hashed to its value from the 67.5 x 25.5 mm box again:
 * eef295cd…, 962354ed…, a960b734…, 1e937d21…, 974803fe…, 1eb3bd35…. The companions print no price and keep theirs.
 *
 * All eight forms were re-taken on 2026-12-09, when the letterhead moved onto the title's line (`logoTitleRow`,
 * `reporting/pdf/logo.ts`). With the old letterhead CSS, the old top-bar margin rule and the old title blocks put back
 * in place of the new ones (and the new ref-part rule taken out), every form hashed to its value from 2026-12-07 again,
 * and each title block read the same words: cdbf0c6d…, d59d95f7…, 90a838ba…, 344a3e63…, fa6244bb…, 255405d8…,
 * 878742d7…, e4aa0b98…. The worksheets print no letterhead and keep their hashes.
 *
 * All ten were re-taken on 2026-12-10, when every export's unit and quantity columns took the short words (owner:
 * „Мяр." / „Кол.", „UoM" / „Qty", „ME" / „Mge.", „Мер." / „Кол.", a bill's article-unit column too). With the old
 * words put back in the dictionaries, and the companion form's old CSS comment (its hash covers the CSS), every form and
 * worksheet hashed to its value before that again: 25ee22a1…, 73c6ef73…, 9eff645e…, 51daa371…, 45b583ab…, 630e30ea…,
 * 6932e3da…, d51cf1b8…, 1cfe5c2e…, 699fb606….
 *
 * The six invoice forms were re-taken on 2026-12-12, when a line's „Стойност" became the figure the document's page
 * shows (owner): its own terms, not the stored gross less the stored VAT. The second line (2.5 × 4.0000 less 1 %,
 * stored 9) prints 9.90 where its form takes the discount (the sales invoice, the note, the proforma) and 10.00 where
 * it takes none (the bill, the cash sale), in place of 9.00. With 9.00 put back in those cells, every form hashed to
 * its value from 2026-12-10 again: c9d4e446…, 7b08de42…, 6c6e5a66…, 684d9dd9…, caf0f98e…, df19f63b…. The companions
 * print no figure and keep theirs.
 *
 * The cash sale was re-taken on 2026-12-13, when its form began to take a line discount (owner): its second line prints
 * 9.90 where it printed 10.00, the one difference (3ddb0f8a… before). A cash sale without a discount, as every one stored
 * before that day, prints byte for byte as it did (`CASH_SALE_NO_DISCOUNT`, below).
 *
 * All eight forms and that cash sale were re-taken on 2026-12-14, when a dotted rule began to fall between two lines on
 * every document (owner, #1226: `LINE_SEPARATOR` in `LINE_GRID_CSS`, `reporting/pdf/line-grid.ts`). With the one rule
 * taken out of `LINE_GRID_CSS`, every form hashed to its value from 2026-12-13 again: 5dcdf4f1…, 3e4e0cd1…, 143bb242…,
 * 87c3af49…, 5b950ea0…, 345f5f5b…, 3848445c…, e658ee0d…, and the cash sale without a discount 865e8ce5…. The
 * worksheets' hashes read their cells' values, which the rule does not touch: they keep theirs.
 *
 * The credit note was re-taken on 2026-12-15, when a credit or debit note began to print as the ОРИГИНАЛ and an
 * unmarked copy, as a sales invoice does (owner, #1251: `printsOriginalAndCopy`). It was 9f029458… before.
 *
 * The certificate was re-taken on 2026-12-15 (#1254), when a quantity began to print as many decimals as it holds, up
 * to eight. The certificate printed it with none, so its 2.5 kg read 3 and its total of 12.5 read 13; it prints 2.5
 * and 12.5 now, as its worksheet always did. With the old `toFixed(0)` put back, it hashed to 78e522be… again. The
 * handover protocol prints three decimals at least, as before.
 *
 * All eight forms and the cash sale without a discount were re-taken on 2026-12-15 (#1256), when the page foot left the
 * page for Chrome's footer template, in the bottom margin (`reporting/pdf/page-foot.ts`): a fixed foot in the page had
 * every page but the last print its lines over it. Each form lost exactly three things, its `.page-foot` div, the CSS
 * of it, and the body's `padding-bottom: 14mm` that reserved its room, and nothing else: every string these hashes
 * read, before and after, was diffed whole. They were 9a49156b…, 4840bb02…, 4d76d011…, 33e07613…, dc360c6f…,
 * 0bf9ba83…, 510e6fcc…, 1c242a58…, and the cash sale without a discount 0c26df57…. The worksheets keep theirs.
 *
 * The credit note was re-taken on 2026-12-17 (#1340), when a credit note began to print its amounts with a minus
 * (owner: a credit note is money out). Its ten figures (two line values, the tax base, the VAT and the total, on each
 * copy) carry the minus and nothing else changed: with the minus taken out of them, it hashes to 3aa2db7b… again.
 *
 * The bill was re-taken on 2026-12-29 (#1784), when its form began to take a line discount: its second line prints 9.90 where
 * it printed 10.00, the one difference (with 10.00 put back it hashes to 833273a7… again). A bill without a discount
 * prints byte for byte as it did (`BILL_NO_DISCOUNT`, below).
 */
const BEFORE: Record<string, string> = {
  'invoice: sales invoice, with its place (bg)': '78b6b1da7d180e0c0587d048ed2d108323ff3aa5f2456fc21fe41977dda1a8c1',
  'invoice: sales invoice, no place (en)': '1f0618ca347f31e4e277ccb702af8b21cb62ed919be91830ae37041d54e63ecb',
  'invoice: bill (bg)': 'a2f3f88bc55ec062c311d6c65a467b2a5475215aacb9594cf67b158cdfa9426c',
  'invoice: credit note (de)': '47aa3a03feec094c6d962624daa6943fa6a68b42fb10035203561e8c99ea529a',
  'invoice: draft proforma (mk)': '3ee0b60a0c3ce1be881c6edb1a2f13b6f6a3e015246257af75efe7f1b82c0aa2',
  'invoice: cash sale (bg)': 'a7ff426804daa2666d05a3b743b17ce8fc3ecdb4530d176bdf1a88ff1f12a994',
  'companion: certificate (bg)': 'b42cb8e3d353cf8c88835558ec286c6af037eba1d2ef38944036c3572185a3b4',
  'sheet: certificate (bg)': 'c507749cdbe5d1b5b91cb3a71b31c277823de598ae4accc0027a81310796211a',
  'companion: handover protocol (en)': '90cd5cc268b7540b90e42726c866c8b6c48dc37f99fac9e452c155cc640c0a5f',
  'sheet: handover protocol (en)': '8285b80e8e04574a40164a56b2880d9f74e8eb75fefa1a67674f426da190716e',
}

/**
 * The cash sale's print with no line discount, taken from the renderer before a cash sale took one (master at c195bedb),
 * and re-taken with every form on 2026-12-14 for the dotted rule between two lines (865e8ce5… before; above), and on
 * 2026-12-15 for the page foot in the margin (#1256, 0c26df57… before; above).
 */
const CASH_SALE_NO_DISCOUNT = 'e30658780fcd3227512dfb9b74d70e6afeaddc2d46fec8ec98d2e15235ed46f5'

/** A bill's print with no line discount, taken from the renderer before a bill took one (master at 7d2983b8, #1784). */
const BILL_NO_DISCOUNT = '7d6eb9577f4b040de9a169aee03b5e5fff587f4bca9459fd6acb30b7e8c27f0c'

describe('a bill without a discount prints exactly as before a bill took one (#1784)', () => {
  it('the invoice form: bill (bg), its lines without a discount', () => {
    expect(sha(invoiceHtml('bill (bg)', ORG, CONTACT, { lines: LINES.map(l => ({ ...l, discount: 0 })) }))).toBe(BILL_NO_DISCOUNT)
  })
})

describe('a cash sale without a discount prints exactly as before a cash sale took one (2026-12-13)', () => {
  it('the invoice form: cash sale (bg), its lines without a discount', () => {
    expect(sha(invoiceHtml('cash sale (bg)', ORG, CONTACT, { lines: LINES.map(l => ({ ...l, discount: 0 })) }))).toBe(CASH_SALE_NO_DISCOUNT)
  })
})

describe('a document that names no МОЛ and no place of issue prints exactly as before FR-25a', () => {
  for (const name of Object.keys(INVOICES)) {
    it(`the invoice form: ${name}`, () => {
      expect(sha(invoiceHtml(name))).toBe(BEFORE[`invoice: ${name}`])
    })
  }
  for (const name of Object.keys(COMPANIONS)) {
    it(`the companion form: ${name}`, () => {
      expect(sha(companionHtml(name))).toBe(BEFORE[`companion: ${name}`])
    })
    it(`the companion worksheet: ${name}`, async () => {
      expect(sha(await companionSheet(name))).toBe(BEFORE[`sheet: ${name}`])
    })
  }
})

describe('…and so does one whose fields are there but say nothing', () => {
  // A cleared field, whitespace, and the activity code, which no document prints.
  const org = { ...ORG, representative: '  ', placeOfIssue: '', activityCode: '47.52' }
  const contact = { ...CONTACT, representative: '' }

  for (const name of Object.keys(INVOICES)) {
    it(`the invoice form: ${name}`, () => {
      expect(sha(invoiceHtml(name, org, contact))).toBe(BEFORE[`invoice: ${name}`])
    })
  }
  for (const name of Object.keys(COMPANIONS)) {
    const blank = { recipient: { representative: '' }, supplier: { representative: ' ' } }
    it(`the companion form and its worksheet: ${name}`, async () => {
      expect(sha(companionHtml(name, blank))).toBe(BEFORE[`companion: ${name}`])
      expect(sha(await companionSheet(name, blank))).toBe(BEFORE[`sheet: ${name}`])
    })
  }
})

describe('the place of issue: the document\'s own place wins, the company\'s stands in for none', () => {
  it('a document with no place prints the company\'s', () => {
    const html = invoiceHtml('sales invoice, no place (en)', { ...ORG, placeOfIssue: '  Testville ' })
    expect(html).toContain('<td>Place of transaction: Testville</td>')
  })

  it('a document with a place prints its own, never the company\'s', () => {
    const html = invoiceHtml('sales invoice, with its place (bg)', { ...ORG, placeOfIssue: 'Другоград' })
    expect(html).toContain('<td>Място на сделката: Тестоград</td>')
    expect(html).not.toContain('Другоград')
    expect(invoiceHtml('credit note (de)', { ...ORG, placeOfIssue: 'Anderswo' })).not.toContain('Anderswo')
  })

  it('a bill is its supplier\'s document: the company\'s place never stands in for where the supplier issued it', () => {
    expect(invoiceHtml('bill (bg)', { ...ORG, placeOfIssue: 'Тестоград' })).not.toContain('Място на сделката')
    expect(invoiceHtml('bill (bg)', { ...ORG, placeOfIssue: 'Тестоград' }, CONTACT, { placeOfTransaction: 'Пробоград' }))
      .toContain('<td>Място на сделката: Пробоград</td>')
  })

  it('a document whose place is blank takes the company\'s; neither prints nothing', () => {
    expect(invoiceHtml('cash sale (bg)', { ...ORG, placeOfIssue: 'Тестоград' }, CONTACT, { placeOfTransaction: '   ' }))
      .toContain('<td>Място на сделката: Тестоград</td>')
    expect(invoiceHtml('cash sale (bg)')).not.toContain('Място на сделката')
  })
})

/**
 * Owner, 2026-12-12: „МОЛ" is never printed on any document. The parties keep it (the contact, the company, the
 * screens): a document whose parties name one prints byte for byte as one whose parties name none, and no print reads
 * the field. `integration/print-no-representative.flow` holds every kind through the routes, PDF text and sheet cells.
 */
describe('no document prints a party\'s МОЛ, whoever names one', () => {
  const org = { ...ORG, representative: ' Лице Издател ' }
  const contact = { ...CONTACT, representative: 'Лице Клиент' }

  for (const name of Object.keys(INVOICES)) {
    it(`the invoice form: ${name}`, () => {
      expect(sha(invoiceHtml(name, org, contact))).toBe(BEFORE[`invoice: ${name}`])
    })
  }
  for (const name of Object.keys(COMPANIONS)) {
    const parties = { recipient: { representative: 'Лице Клиент' }, supplier: { representative: 'Лице Издател' } }
    it(`the companion form and its worksheet: ${name}`, async () => {
      expect(sha(companionHtml(name, parties))).toBe(BEFORE[`companion: ${name}`])
      expect(sha(await companionSheet(name, parties))).toBe(BEFORE[`sheet: ${name}`])
    })
  }

  it('no print reads the field', () => {
    const root = join(import.meta.dir, '../../../reporting/src')
    const reading = readdirSync(root, { recursive: true }).map(String).filter((f) => /\.ts$/.test(f))
      .filter((f) => /representative/i.test(readFileSync(join(root, f), 'utf8')))
    expect(reading).toEqual([])
  })
})
