import type { IInvoice, IOrg, IContact } from 'db/models'
import { placeOfIssueOf } from 'config/party-identity'
import { markdownToPdf, escHtml as esc, fmtDate, currencyMark, flattenHtml } from './base.pdf.js'
import { invoiceDocI18n, invoiceDocTitle, printsOriginalAndCopy } from '../invoice-doc.i18n.js'
import { documentTexts } from '../document-texts.js'
import { unitLabel } from '../unit.i18n.js'
import { logoTitleRow, LOGO_CSS } from './logo.js'
import { GRID_CELL_PADDING_X, GRID_EDGE_PADDING_X, GRID_FIT_CLASS, GRID_GUTTER_PX, LINE_GRID_CSS } from './line-grid.js'
import { pageMargin } from './page-margins.js'
import { formFootTemplate } from './page-foot.js'
import { documentLineFigures } from 'config/line-amounts'
import { discountRowsOf } from '../discount-rows.js'
import { shownAmount } from 'config/money-sign'
import { money, price, trimQty } from './line-format.js'
import { PRINT_LINE_CSS, bandableKeys, printLineTableHtml, type PrintLinePlan, type PrintLineSpec } from './print-line-table.js'
import { fitPrintLinePlan } from './print-line-fit.js'

/**
 * Line-item columns, keyed to the shared export catalog (ui-shared useExportColumns
 * + invoice-export.controller ALLOWED_COLUMN_KEYS). When `columns` is supplied the
 * table renders only the selected line columns (so e.g. unchecking Discount in the
 * print dialog actually drops the column); when omitted, the statutory set renders.
 *
 * No column carries a width: every column but the description is exactly as wide as its widest
 * entry and the description takes the rest of the line (line-grid.ts).
 */
type LineColKey = 'lineNo' | 'description' | 'unit' | 'quantity' | 'unitPrice' | 'discount' | 'taxRate' | 'lineTotal'

interface LineCol {
  key: LineColKey
  align: 'left' | 'center' | 'right'
  cell: (line: any, i: number, locale: string | undefined, doc: any) => string
}

const LINE_COLS: LineCol[] = [
  { key: 'lineNo', align: 'left', cell: (_l, i) => String(i + 1) },
  { key: 'description', align: 'left', cell: (l) => String(l.description ?? '') },
  // `unit` holds the canonical code (`pcs`); the form prints the locale's abbreviation („БР.").
  { key: 'unit', align: 'center', cell: (l, _i, locale) => unitLabel(l.unit, locale) },
  { key: 'quantity', align: 'right', cell: (l) => trimQty(l.quantity) },
  { key: 'unitPrice', align: 'right', cell: (l) => price(l.unitPrice) },
  { key: 'discount', align: 'right', cell: (l) => (Number(l.discount) ? money(l.discount) : '') },
  { key: 'taxRate', align: 'right', cell: (l) => (l.taxRate == null ? '' : `${l.taxRate}%`) },
  // „Стойност" is the line's NET value: quantity × the (net) unit price, less the discount where the document's form
  // takes one, to the cent: the figure the document's page shows for the line (owner, 2026-12-12). Never the stored
  // gross `lineTotal` less the stored VAT, each rounded on its own: that sat a cent off the page's figure. A credit
  // note's with its minus, as its page shows it (#1340); the quantity and the price stay as typed.
  { key: 'lineTotal', align: 'right', cell: (l, _i, _locale, doc) => money(shownAmount(doc?.type, documentLineFigures(l, doc).net)) },
]

/** The description is the one column that wraps; every other one is fitted to its contents. */
function sizing(c: LineCol): string {
  return c.key === 'description' ? 'desc' : GRID_FIT_CLASS
}

/** The legacy form's column set — used when the caller does not pick columns explicitly. */
const DEFAULT_COLS: LineColKey[] = ['lineNo', 'description', 'unit', 'quantity', 'unitPrice', 'discount', 'lineTotal']

function contactName(contact: any): string {
  return contact?.companyName || [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || ''
}

function pickAddress(entity: any, fallback?: any) {
  const addr = entity?.addresses?.find((a: any) => a.isDefault) || entity?.addresses?.[0] || fallback
  return {
    city: addr?.city || '',
    street: [addr?.street, addr?.street2].filter(Boolean).join(' '),
  }
}

const CSS = `
  ${LOGO_CSS}
  body { font-family: "DejaVu Sans", "Liberation Sans", Arial, sans-serif; font-size: 9pt;
    color: #000; max-width: none; padding: 0; margin: 0; }
  table { border-collapse: collapse; border: 0; display: table; width: 100%; margin: 0; }
  table tr, table tbody tr, table tbody tr:nth-child(2n) { background: transparent; border: 0; }
  table td, table th { border: 0; }
  table.top-bar, div.title-row { margin-bottom: 14px; }
  /* Left spacer and meta cell are equal, so the title column sits centred on the page. */
  table.top-bar td.side-cell { width: 27%; }
  table.top-bar td.title-cell { text-align: center; vertical-align: top; width: 46%; }
  table.top-bar td.meta-cell { vertical-align: top; width: 27%; }
  h1.doc-title { font-size: 16pt; font-weight: 700; margin: 0; line-height: 1.2; }
  .copy-mark { font-size: 11pt; font-weight: 700; margin-top: 2px; }
  table.meta { font-size: 8.5pt; width: auto; margin-left: auto; }
  table.meta td { padding: 0 0 1px 0; white-space: nowrap; }
  table.meta td.k { text-align: right; padding-right: 10px; }
  table.meta td.v { text-align: right; font-weight: 700; }
  table.meta span.ref-part { white-space: nowrap; }
  /* Per-print free text: its own row under the title and the number block, full width, with
     the typed line breaks kept. Absent when nothing was typed, so the header closes up. */
  .head-note { margin: 0 0 12px 0; font-size: 8.5pt; line-height: 1.35;
    white-space: pre-wrap; overflow-wrap: break-word; }
  table.parties { margin-bottom: 16px; font-size: 8.5pt; }
  table.parties td { padding: 2px 0; vertical-align: top; }
  /* Each party's half follows the line grid's rules (line-grid.ts): its text starts one edge
     inset inside it (the band's title and the keys, in line with the line numbers) and ends one
     inset short of its end, and a key keeps one gutter from its value, whatever the language's
     title. The band sets only its vertical padding: a shorthand there outranks these.
     The keys take 13% of the line, as on the protocol and the certificate. At 11% a title and
     its padding outgrew that share in some languages, the table took the difference from the
     other half, and the band's two halves came out up to 20px unequal (ДОСТАВУВАЧ). */
  table.parties td.k { width: 13%; padding-left: ${GRID_EDGE_PADDING_X}; padding-right: ${GRID_GUTTER_PX}px; }
  table.parties td.v { width: 31%; padding-right: ${GRID_EDGE_PADDING_X}; }
  table.parties td.gap { width: 6%; }
  table.parties tr.band td { background: #ebebeb; font-weight: 700; padding-top: 3px; padding-bottom: 3px; }
  table.parties tr.band td.gap { background: transparent; }
  table.lines { font-size: 8.5pt; }
  table.lines thead th { border-bottom: 1px solid #000; border-top: 1px solid #000;
    padding: 4px ${GRID_CELL_PADDING_X}; font-weight: 700; background: #ebebeb; }
  table.lines tbody td { padding: 2.5px ${GRID_CELL_PADDING_X}; vertical-align: top; }
  table.lines tbody tr:last-child td { border-bottom: 1px solid #000; }
  ${LINE_GRID_CSS}
  table.totals { margin-top: 8px; font-size: 8.5pt; }
  table.totals td { padding: 0 0 1px 0; }
  /* In line with the text of the line grid's first column above it, the line numbers. */
  table.totals td.words { vertical-align: top; width: 52%; padding-left: ${GRID_EDGE_PADDING_X};
    padding-top: 4px; }
  table.totals td.box-cell { width: 48%; vertical-align: top; }
  /* The 1px right margin keeps the border off the page's clip edge — sitting exactly on it,
     Chromium shaves the stroke on some renders. The wider right padding stops the amounts
     (the 13pt total above all) from printing right against that border. */
  .totals-box { border: 1px solid #000; border-radius: 6px; padding: 5px 14px 6px 12px;
    margin-right: 1px; }
  table.tbox td { padding: 0 0 1px 0; }
  table.tbox td.tk { text-align: left; padding-right: 10px; }
  table.tbox td.tv { text-align: right; white-space: nowrap; font-weight: 700; }
  /* The amount due is the figure the reader looks for — it carries the block. */
  table.tbox tr.grand td { padding-top: 3px; font-weight: 700; line-height: 1.25; vertical-align: bottom; }
  table.tbox tr.grand td.tk { font-size: 9.5pt; }
  table.tbox tr.grand td.tv { font-size: 13pt; }
  .copy-break { page-break-before: always; break-before: page; }
  table.meta-row { margin-top: 14px; font-size: 8.5pt; }
  /* Padding is written out in full: the renderer's own table style otherwise leaves a left
     inset that pushes these rows out of line with the rest of the form. */
  table.meta-row td { padding: 6px 0 0 0; }
  table.banks { margin-top: 8px; font-size: 8.5pt; }
  table.banks td { padding: 1px 0; vertical-align: top; }
  table.banks td.b-name { width: 30%; }
  table.banks td.b-bic { width: 20%; }
  p.notice { margin: 12px 0 0 0; text-align: justify; font-size: 8pt; line-height: 1.35; }
  p.note-rest { margin: 6px 0 0 0; font-size: 8pt; }
  table.signatures { margin-top: 22px; font-size: 8.5pt; }
  table.signatures td { width: 50%; padding: 2px 0 0 0; vertical-align: top; }
  table.signatures td.sig-line { padding: 12px 0 0 0; }
  p.stamp-note { margin: 18px 0 0 0; font-size: 8pt; }
  /* A draft (FR-22.18): across every page, light enough to read the document through. */
  .draft-watermark { position: fixed; top: 38%; left: 0; right: 0; text-align: center;
    font-size: 88pt; font-weight: 700; letter-spacing: 0.08em; color: rgba(0, 0, 0, 0.09);
    transform: rotate(-28deg); z-index: 0; pointer-events: none; }
`

/**
 * A document's terms under its notes, and a note's reason in the number block (#1253). Appended only when one of them
 * prints, so a document without either prints byte for byte as before. Both are free text: typed line breaks are kept,
 * and a word too long for the line breaks rather than widen it (nothing on the title's line may be wider than the page:
 * Chrome would print the page shrunk, `logo.ts`). The number block's other values stay whole.
 */
const DOC_TEXT_CSS = `
  div.title-row table.meta td.v.doc-text, table.meta td.v.doc-text { white-space: pre-wrap; overflow-wrap: anywhere; }
  p.doc-terms { margin: 6px 0 0 0; font-size: 8pt; white-space: pre-wrap; overflow-wrap: anywhere; }
`

export interface InvoicePdfOptions {
  locale?: string
  /**
   * Print marker under the title. When set, exactly one copy is rendered with that marker;
   * when omitted, an outgoing invoice, credit note or debit note renders the ОРИГИНАЛ and an
   * unmarked copy (`printsOriginalAndCopy`), and every other document type a single ОРИГИНАЛ.
   */
  copyMark?: 'original' | 'copy'
  /** Page-foot issuer line. */
  footerText?: string
  /**
   * The print note, shown under the number/date block: this print's own, which replaces the document's
   * `printNote` (an empty one prints nothing, and the header closes up as if the field did not exist).
   * Unset, the document's stored `printNote` prints (#1253).
   */
  headerNote?: string
  /**
   * The grid's columns (`lineColumns`, 2026-12-10), with what the lines' ids name. When set, it ALONE decides the line
   * table (`print-line-table.ts`) and the legacy `columns` decide nothing here. Unset, the form prints as it always did.
   */
  lineColumns?: PrintLineSpec
  /** Where that table prints (page, type, bands): `generateInvoicePDF` measures it (`print-line-fit.ts`). Unset: upright. */
  linePlan?: PrintLinePlan
}

/** Longest header note the form will print; beyond this it would crowd the parties band. */
export { HEADER_NOTE_MAX } from '../document-texts.js'

/**
 * The invoicing document as the Bulgarian statutory invoice form: logo and centred title with
 * number/date/УНП at the right, shaded ПОЛУЧАТЕЛ / ДОСТАВЧИК bands, the priced line table,
 * the boxed tax-base/ДДС/total block beside the amount in words, payment and bank details, the
 * two statutory notices and the signature lines. Sales invoices carry a second, КОПИЕ-marked
 * copy on a fresh page.
 *
 * Exported apart from the PDF call so the layout can be rendered and inspected without a
 * Chromium round-trip.
 */
export function buildInvoiceHtml(
  invoice: IInvoice,
  org: IOrg,
  contact: IContact,
  columns?: string[],
  options?: InvoicePdfOptions,
): { html: string; css: string; foot: string } {
  const locale = options?.locale
  const i18n = invoiceDocI18n(locale)
  const L = i18n.label
  const H = i18n.header
  const inv = invoice as any
  const cur = currencyMark(inv.currency)
  // Its print note, reason, notes and terms, each only when it holds text (#1253), and „Словом" (`document-texts.ts`).
  const texts = documentTexts(inv, options?.headerNote)

  /**
   * FR-22.18: a document printed before it is issued. Its DRF- number goes when it is issued, so
   * the page never shows it — a customer holding the printout would hold a number no invoice
   * has. Every page says ЧЕРНОВА instead, and it prints as one copy: it is nobody's original.
   */
  const isDraft = inv.status === 'draft'

  /**
   * A reference's parts, joined by " · " as they always printed. Each part is kept whole with the "·" after it, so a
   * line too narrow for the whole reference (beside the letterhead, `logoTitleRow`) breaks only between parts: never
   * inside a number, never between a label and its value.
   */
  const refParts = (parts: string[]) => {
    const kept = parts.filter(Boolean)
    return kept.map((p, i) => `<span class="ref-part">${p}${i < kept.length - 1 ? ' ·' : ''}</span>`).join(' ')
  }

  // ── Title + number/date/УНП ──
  const metaRows = [
    isDraft ? '' : `<tr><td class="k">${esc(L.number)}:</td><td class="v">${esc(inv.invoiceNumber)}</td></tr>`,
    `<tr><td class="k">${esc(L.date)}:</td><td class="v">${fmtDate(inv.issueDate)}</td></tr>`,
    // УНП is only present on fiscally-registered sales; the line is omitted otherwise rather
    // than printed empty, since an invented number would be a compliance defect.
    // A till document carries it in its register block (FR-21).
    (inv.unpNumber || inv.register?.unp)
      ? `<tr><td class="k">${esc(L.unp)} :</td><td class="v">${esc(inv.unpNumber || inv.register.unp)}</td></tr>`
      : '',
    // #171: an invoice issued for a cash sale names it — number and the date of the sale, and for a
    // till sale its УНП and fiscal receipt (FR-21 §3.9).
    inv.cashSaleRef?.number
      ? `<tr><td class="k">${esc(L.forCashSale)}:</td><td class="v">${refParts([
        `${esc(inv.cashSaleRef.number)} / ${fmtDate(inv.cashSaleRef.issueDate)}`,
        inv.cashSaleRef.unp ? `${esc(L.unp)} ${esc(inv.cashSaleRef.unp)}` : '',
        inv.cashSaleRef.receiptNumber ? `${esc(L.receiptNo)} ${esc(inv.cashSaleRef.receiptNumber)}` : '',
      ])}</td></tr>`
      : '',
    // A credit or debit note names the invoice it corrects: ЗДДС wants its number and date on the note
    // (`relatedInvoiceRef`, filled by the export from `relatedInvoiceId`). A payment's receipt names the
    // invoice it paid the same way (`register.paidInvoiceId`).
    inv.relatedInvoiceRef?.number
      ? `<tr><td class="k">${esc(L.forInvoice)}:</td><td class="v">${esc(inv.relatedInvoiceRef.number)} / ${fmtDate(inv.relatedInvoiceRef.issueDate)}</td></tr>`
      : '',
    // …and why (#1253): its own reason, typed in its form's Reason box, as a storno's is printed below. Free text, so
    // it wraps (`DOC_TEXT_CSS`).
    texts.reason
      ? `<tr><td class="k">${esc(L.reason)}:</td><td class="v doc-text">${esc(texts.reason)}</td></tr>`
      : '',
    // A storno names the cash sale it reverses, the same way, and why (`stornoRef`, filled by the
    // export from FR-21's `register.storno`).
    (inv.type === 'cash_storno' || inv.type === 'payment_storno') && inv.stornoRef?.number
      ? `<tr><td class="k">${esc(L.stornoOf)}:</td><td class="v">${refParts([
        `${esc(inv.stornoRef.number)} / ${fmtDate(inv.stornoRef.issueDate)}`,
        inv.stornoRef.unp ? `${esc(L.unp)} ${esc(inv.stornoRef.unp)}` : '',
        inv.stornoRef.receiptNumber ? `${esc(L.receiptNo)} ${esc(inv.stornoRef.receiptNumber)}` : '',
      ])}</td></tr>`
      : '',
    (inv.type === 'cash_storno' || inv.type === 'payment_storno') && inv.stornoRef?.reason
      ? `<tr><td class="k">${esc(L.reason)}:</td><td class="v">${esc((i18n.stornoReason as Record<string, string>)[inv.stornoRef.reason] || inv.stornoRef.reason)}</td></tr>`
      : '',
    // FR-23: the fiscal receipts that paid it, each with its number and УНП.
    ...((inv as any).paymentReceipts || []).map((r: any) =>
      `<tr><td class="k">${esc(L.paidByReceipt)}:</td><td class="v">${refParts([
        esc(r.number),
        r.unp ? `${esc(L.unp)} ${esc(r.unp)}` : '',
        r.receiptNumber ? `${esc(L.receiptNo)} ${esc(r.receiptNumber)}` : '',
      ])}</td></tr>`),
  ].join('')

  // Whitespace-only text is no text: it must not open an empty block under the meta rows.
  const noteBlock = texts.printNote ? `<div class="head-note">${esc(texts.printNote)}</div>` : ''

  const logo = (org as any)?.logo
  const title = `<h1 class="doc-title">${esc(invoiceDocTitle(inv.type, inv.direction, locale))}</h1>`
  const meta = `<table class="meta">${metaRows}</table>`
  // A `null` marker prints the unmarked copy — the line is kept, so both copies lay out alike.
  const copyMark = (mark: string | null) => `<div class="copy-mark">${mark ? esc(mark) : '&nbsp;'}</div>`
  // The letterhead, the title and the number/date block share one line (`logoTitleRow`). Without a logo the title
  // line is the one it always was.
  const topBar = (mark: string | null) => logoTitleRow({ logo, title: `${title}${copyMark(mark)}`, meta }) ?? `
    <table class="top-bar">
      <tr>
        <td class="side-cell"></td>
        <td class="title-cell">
          ${title}
          ${copyMark(mark)}
        </td>
        <td class="meta-cell">${meta}</td>
      </tr>
    </table>`

  // ── Parties. On an incoming bill the counterparty is the supplier, so the two columns swap. ──
  const orgAddr = pickAddress(org)
  const contactAddr = pickAddress(contact, inv.billingAddress)
  const orgParty = {
    name: (org as any)?.name || '',
    city: orgAddr.city,
    street: orgAddr.street,
    taxId: (org as any)?.taxNumber || '',
    vatId: (org as any)?.vatNumber || '',
  }
  const contactParty = {
    name: contactName(contact),
    city: contactAddr.city,
    street: contactAddr.street,
    taxId: (contact as any)?.taxNumber || '',
    vatId: (contact as any)?.vatNumber || '',
  }
  const [recipient, supplier] = inv.direction === 'incoming'
    ? [orgParty, contactParty]
    : [contactParty, orgParty]

  const partyRow = (key: string, left: string, right: string) => `
    <tr>
      <td class="k">${esc(key)}</td><td class="v">${esc(left)}</td>
      <td class="gap"></td>
      <td class="k">${esc(key)}</td><td class="v">${esc(right)}</td>
    </tr>`

  const parties = `
    <table class="parties">
      <tr class="band">
        <td class="k">${esc(L.recipient)}</td><td class="v">${esc(recipient.name)}</td>
        <td class="gap"></td>
        <td class="k">${esc(L.supplier)}</td><td class="v">${esc(supplier.name)}</td>
      </tr>
      ${partyRow(L.city, recipient.city, supplier.city)}
      ${partyRow(L.address, recipient.street, supplier.street)}
      ${partyRow(L.taxId, recipient.taxId, supplier.taxId)}
      ${partyRow(L.vatId, recipient.vatId, supplier.vatId)}
    </table>`
  // No party's МОЛ, whoever names one: no document prints it (owner, 2026-12-12; FR-25a had it close each block).

  // ── Line table ──
  const wanted = new Set(columns?.length ? columns : DEFAULT_COLS)
  const picked = LINE_COLS.filter(c => wanted.has(c.key))
  // A column selection that leaves nothing printable still has to produce a usable document.
  const cols = picked.length ? picked : LINE_COLS.filter(c => c.key === 'description' || c.key === 'lineTotal')

  const headCells = cols.map(c => {
    // The legacy form centres the Име heading over its left-aligned values.
    const align = c.key === 'description' ? 'center' : c.align
    return `<th class="a-${align} ${sizing(c)}">${esc(H[c.key])}</th>`
  }).join('')

  const bodyRows = (inv.lines || []).map((line: any, i: number) => {
    const cells = cols.map(c => `<td class="a-${c.align} ${sizing(c)}">${esc(c.cell(line, i, locale, inv))}</td>`).join('')
    return `<tr>${cells}</tr>`
  }).join('')

  const table = `
    <table class="lines">
      <thead><tr>${headCells}</tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>`

  // ── Totals beside the amount in words; the notes under them, and the terms under the notes (#1253) ──
  const { words, notes: rest, terms } = texts
  // Named as on screen ("Tax Total (20%)"), and only when one rate covers the whole document.
  const vatRateLabel = (() => {
    const rates = [...new Set((inv.lines || []).map((l: any) => Number(l.taxRate || 0)))]
    return rates.length === 1 ? `${L.taxTotal} (${rates[0]}%)` : L.taxTotal
  })()
  // A credit note's totals with their minus, as its page shows them (#1340, `config/money-sign`). „Словом" beside them
  // stays the words its form wrote: the amount, under the note's own title.
  const shown = (n: unknown) => money(shownAmount(inv.type, Number(n) || 0))
  const off = discountRowsOf(inv)
  const discountRows = off && `
              <tr><td class="tk">${esc(L.discountTotal)}</td><td class="tv">${shown(-off.discount)} ${esc(cur)}</td></tr>
              <tr><td class="tk">${esc(L.taxBase)}</td><td class="tv">${shown(off.taxBase)} ${esc(cur)}</td></tr>`
  const totals = `
    <table class="totals">
      <tr>
        <td class="words">${words ? esc(words) : ''}</td>
        <td class="box-cell">
          <div class="totals-box">
            <table class="tbox">
              <tr>
                <td class="tk">${esc(L.subtotal)}</td><td class="tv">${shown(inv.subtotal)} ${esc(cur)}</td>
              </tr>${discountRows || ''}
              <tr><td class="tk">${esc(vatRateLabel)}</td><td class="tv">${shown(inv.taxTotal)} ${esc(cur)}</td></tr>
              <tr class="grand"><td class="tk">${esc(L.total)}</td><td class="tv">${shown(inv.total)} ${esc(cur)}</td></tr>
            </table>
          </div>
        </td>
      </tr>
    </table>
    ${rest ? `<p class="note-rest">${esc(rest)}</p>` : ''}
    ${terms ? `<p class="doc-terms">${esc(L.terms)}: ${esc(terms)}</p>` : ''}`

  // ── Tax event / place / payment ──
  const payMethod = (i18n.paymentMethod as Record<string, string>)[inv.paymentMethod || ''] || ''
  // FR-25a: the document's own place wins; the company's place of issue stands in for a document that has none — on a
  // document the company issued. A bill is its supplier's: where the supplier issued it is not ours to fill in.
  const place = placeOfIssueOf(inv.placeOfTransaction, inv.direction === 'incoming' ? null : org)
  const metaRow = `
    <table class="meta-row">
      <tr>
        <td>${esc(L.taxEventDate)}: ${fmtDate(inv.taxEventDate || inv.issueDate)}</td>
        <td>${place ? `${esc(L.placeOfTransaction)}: ${esc(place)}` : ''}</td>
        <td style="text-align:right">${payMethod ? `${esc(L.payment)}: ${esc(payMethod)}` : ''}</td>
      </tr>
    </table>`

  // Bank details are only meaningful when we are the one being paid.
  const bankList: any[] = inv.direction === 'incoming' ? [] : ((org as any)?.bankDetails || [])
  const banks = bankList.length
    ? `<table class="banks">${bankList.map(b => `
        <tr>
          <td class="b-name">${esc(L.bank)}: ${esc(b.bankName || '')}</td>
          <td class="b-bic">${b.swift ? `${esc(L.bic)}: ${esc(b.swift)}` : ''}</td>
          <td>${b.iban ? `${esc(L.iban)}: ${esc(b.iban)}` : (b.accountNumber ? esc(b.accountNumber) : '')}</td>
        </tr>`).join('')}</table>`
    : ''

  const signatures = `
    <table class="signatures">
      <tr>
        <td>${esc(L.receivedBy)}:${inv.receivedBy ? ` ${esc(inv.receivedBy)}` : ''}</td>
        <td>${esc(L.preparedBy)}: ${esc(inv.preparedBy || '')}</td>
      </tr>
      <tr>
        <td class="sig-line">${esc(L.signature)}:</td>
        <td class="sig-line">${esc(L.signature)}:</td>
      </tr>
    </table>`

  /** One printed copy of the document, differing only in the marker under the title. */
  const copy = (mark: string | null) => `
${topBar(mark)}
${noteBlock}
${parties}
${options?.lineColumns ? printLineTableHtml(inv.lines || [], { ...options.lineColumns, document: inv }, locale, options.linePlan) : table}
${totals}
${metaRow}
${banks}
<p class="notice">${esc(i18n.notice.gdpr)}</p>
${signatures}
<p class="stamp-note">${esc(i18n.notice.stamp)}</p>
`

  // An invoice, a credit note and a debit note are handed out in two copies — the ОРИГИНАЛ for the
  // customer and an unmarked one for the issuer — so the PDF carries both, the second starting on a
  // fresh page (`printsOriginalAndCopy`, #1251: the notes too). Callers that ask for a specific marker
  // (a reprint of one copy) get that single copy.
  const inTwoCopies = printsOriginalAndCopy(inv)
  const body = isDraft
    ? copy(i18n.copyMark.draft)
    : options?.copyMark
      ? copy(options.copyMark === 'copy' ? i18n.copyMark.copy : i18n.copyMark.original)
      : inTwoCopies
        ? `${copy(i18n.copyMark.original)}\n<div class="copy-break"></div>\n${copy(null)}`
        : copy(i18n.copyMark.original)

  // Fixed, so Chromium repeats it on every printed page of a long draft.
  const watermark = isDraft ? `<div class="draft-watermark">${esc(i18n.copyMark.draft)}</div>` : ''

  const html = `
${watermark}
${body}
`

  return {
    html: flattenHtml(html),
    // The page foot prints in the bottom margin, on every page (`page-foot.ts`).
    foot: formFootTemplate(options?.footerText || '', locale),
    css: `${CSS}\n  .a-left { text-align: left; }\n  .a-center { text-align: center; }\n  .a-right { text-align: right; }\n${options?.lineColumns ? PRINT_LINE_CSS : ''}`
      + (texts.reason || texts.terms ? DOC_TEXT_CSS : ''),
  }
}

/**
 * The invoice form's page: tighter at the top so the letterhead starts near the sheet edge, as on
 * the legacy form, and the shared side margins (page-margins.ts).
 */
export const INVOICE_MARGIN = pageMargin('8mm', '14mm')

/** Render the form of `buildInvoiceHtml` to an A4 PDF. */
export async function generateInvoicePDF(
  invoice: IInvoice,
  org: IOrg,
  contact: IContact,
  columns?: string[],
  options?: InvoicePdfOptions,
): Promise<Buffer<ArrayBuffer> | undefined> {
  // The grid's columns can be wider than an upright page: measured, never past it (`print-line-fit.ts`).
  const linePlan = options?.lineColumns
    ? await fitPrintLinePlan((plan) => buildInvoiceHtml(invoice, org, contact, columns, { ...options, linePlan: plan }),
      bandableKeys(options.lineColumns, options.locale))
    : undefined
  const { html, css, foot } = buildInvoiceHtml(invoice, org, contact, columns, linePlan ? { ...options, linePlan } : options)
  return markdownToPdf(html, {
    css,
    margin: INVOICE_MARGIN,
    footerHtml: foot,
    landscape: linePlan?.landscape,
  })
}
