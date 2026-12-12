import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import ExcelJS from 'exceljs'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { buildCompanionHtml, type CompanionDocData } from 'reporting/pdf/companion-doc.pdf'
import { generateCompanionDocXLSX } from 'reporting/excel/companion-doc.excel'

/**
 * FR-25a §3.5 / §3.7: what a printed document says of its two parties beyond their names and numbers, the МОЛ
 * (`Org.representative`, `Contact.representative`) and the place of issue (`Org.placeOfIssue`, the fallback of the
 * document's own `placeOfTransaction`).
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
  taxId: '000000025',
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
 */
const BEFORE: Record<string, string> = {
  'invoice: sales invoice, with its place (bg)': '5dcdf4f19855aa82d26faf4bd93949b5ffad0c6f20132b9788c7245f3bfe32f4',
  'invoice: sales invoice, no place (en)': '3e4e0cd1fab9058315f6268fa468f6c93bddeba24380e7a4a0ae53db28778d03',
  'invoice: bill (bg)': '143bb2421463ac157715a45e5c73c2fc6f76ac34491025a8d38d010b68254761',
  'invoice: credit note (de)': '87c3af4929c2d3610741db55bd7c9505f4b2acdd0cdf8cb0c6506e6a23ceb915',
  'invoice: draft proforma (mk)': '5b950ea035152d687860a5e320d71d09b8614e959f21e70c9ff315dfcad624a7',
  'invoice: cash sale (bg)': '3ddb0f8a6e20408e57934f40483af0dcc70c1bb574cebacb21933ae32e88c17f',
  'companion: certificate (bg)': '3848445ca7469527c1fa8afde3fd3eb83daa32ae34ddeaef86e870b04a46bfc1',
  'sheet: certificate (bg)': 'c507749cdbe5d1b5b91cb3a71b31c277823de598ae4accc0027a81310796211a',
  'companion: handover protocol (en)': 'e658ee0dbf4515c40b8d24479863cc01e33f90ee95ea38ac70bd144c67b10536',
  'sheet: handover protocol (en)': '8285b80e8e04574a40164a56b2880d9f74e8eb75fefa1a67674f426da190716e',
}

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

/** A party row of the parties table, as the form flattens it: the recipient's half, then the supplier's. */
const partyRow = (key: string, left: string, right: string) =>
  `<td class="k">${key}</td><td class="v">${left}</td>\n<td class="gap"></td>\n<td class="k">${key}</td><td class="v">${right}</td>`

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

describe('the МОЛ closes each party\'s block', () => {
  const org = { ...ORG, representative: ' Лице Издател ' }
  const contact = { ...CONTACT, representative: 'Лице Клиент' }

  it('on a sales document the company is the supplier, on the right, and the customer on the left: in both copies', () => {
    const html = invoiceHtml('sales invoice, with its place (bg)', org, contact)
    const row = partyRow('МОЛ', 'Лице Клиент', 'Лице Издател')
    expect(html.split(row).length - 1).toBe(2)
    // after the VAT number, the last row of the block
    expect(html.indexOf(row)).toBeGreaterThan(html.indexOf('<td class="k">ИН по ДДС</td>'))
    expect(html.indexOf(row)).toBeLessThan(html.indexOf('<table class="lines">'))
  })

  it('on a bill the company is the recipient, on the left', () => {
    expect(invoiceHtml('bill (bg)', org, contact)).toContain(partyRow('МОЛ', 'Лице Издател', 'Лице Клиент'))
  })

  it('a party with none leaves its half empty', () => {
    expect(invoiceHtml('sales invoice, no place (en)', org)).toContain(partyRow('Representative', '', 'Лице Издател'))
    expect(invoiceHtml('credit note (de)', ORG, contact)).toContain(partyRow('Vertreter', 'Лице Клиент', ''))
    expect(invoiceHtml('draft proforma (mk)', org)).toContain(partyRow('Застапник', '', 'Лице Издател'))
  })

  it('is printed as text, never as markup', () => {
    expect(invoiceHtml('bill (bg)', { ...ORG, representative: 'Лице <b>&</b>' })).toContain('Лице &lt;b&gt;&amp;&lt;/b&gt;')
  })

  it('on both companion forms and their worksheets', async () => {
    const parties = { recipient: { representative: 'Лице Клиент' }, supplier: { representative: 'Лице Издател' } }
    expect(companionHtml('certificate (bg)', parties)).toContain(partyRow('МОЛ', 'Лице Клиент', 'Лице Издател'))
    expect(companionHtml('handover protocol (en)', { supplier: { representative: 'Лице Издател' } }))
      .toContain(partyRow('Representative', '', 'Лице Издател'))
    const sheet = await companionSheet('certificate (bg)', parties)
    // right under the tax numbers, the parties' last row
    expect(sheet).toContain([
      '9: ["ЕИК","000000025",null,"ЕИК","000000017"]',
      '10: ["МОЛ","Лице Клиент",null,"МОЛ","Лице Издател"]',
      '11: []',
    ].join('\n'))
  })
})
