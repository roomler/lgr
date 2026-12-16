/**
 * #1321: a history import — the documents of the months before an org came to LGR, brought so that a period's
 * sales, purchases and profit can be read. They must not change the present: no stock, no live counter, no price
 * (`CommitItemOptions.history`, `persist.ts`). Import-pure: the CLI importers use it as the server does.
 *
 *   - A sales line keeps what the goods cost on the day (`unitCost`), as the old system states it. It is a cost
 *     figure: it comes in only on a document of the past and only from a role that sees costs, and it is never
 *     sent back (the schema leaves it out of every read).
 *   - A goods receipt of the old system becomes a received bill from its supplier: its articles, its quantities and
 *     its prices, which are the cost. A correction (`КОРЕКЦИЯ`), a move between the org's own stores and a receipt
 *     with no partner are no purchase and stay out.
 */
import type { DocumentExtraction, ExtractedLineItem } from './types.js'
import { stripPartnerPrefix, type OrgIdentity, type PlusMinusDocument } from './map-plusminus-invoice.js'
import { lineItemName } from './map-plusminus-line.js'

/** The commit items as they may be written: a line's `unitCost` only on a document of the past, from a role that sees costs. */
export function withLineCostsOf<T extends { mapped: any; options?: { history?: boolean } }>(items: T[], seesCosts: boolean): T[] {
  return items.map(item => {
    const lines = item.mapped?.lines
    if (!Array.isArray(lines)) return item
    if (item.options?.history === true && seesCosts) {
      // A cost that is no finite number of zero or more is no cost.
      return { ...item, mapped: { ...item.mapped, lines: lines.map((l: any) => (validCost(l?.unitCost) || l?.unitCost === undefined ? l : withoutCost(l))) } }
    }
    if (!lines.some((l: any) => l && 'unitCost' in l)) return item
    return { ...item, mapped: { ...item.mapped, lines: lines.map(withoutCost) } }
  })
}

const validCost = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0
function withoutCost(l: any): any {
  if (!l || typeof l !== 'object' || !('unitCost' in l)) return l
  const { unitCost: _drop, ...rest } = l
  return rest
}

const num = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(String(v).replace(',', '.'))
  return Number.isFinite(n) ? n : undefined
}
const pmDate = (v: unknown): string | undefined => {
  const s = String(v ?? '')
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : undefined
}
const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp

/** A sales line's cost on the day: PlusMinus's `averagePrice`, the store's average cost when it sold. */
export function plusminusLineCost(line: { averagePrice?: unknown }): number | undefined {
  const v = num(line?.averagePrice)
  return v !== undefined && v >= 0 ? v : undefined
}

/**
 * Why a goods receipt is no purchase, or null when it is one. `internal` names the partners that are the org's
 * own stores (a move between them buys nothing).
 */
export function receiptNotAPurchase(doc: PlusMinusDocument, internal: RegExp): string | null {
  const partner = stripPartnerPrefix(doc.header?.partner)
  if (!partner) return 'no partner'
  if (/КОРЕКЦИЯ/i.test(partner)) return 'a correction'
  if (internal.test(partner)) return 'a move between own stores'
  const lines = (doc.lines || []).filter(l => (num(l.quantity) ?? 0) !== 0)
  if (!lines.length) return 'no quantity (a price restatement)'
  const value = lines.reduce((s, l) => s + (num(l.sum) ?? (num(l.quantity) ?? 0) * (num(l.price) ?? 0)), 0)
  if (value <= 0) return 'returns only'
  return null
}

/** The partners that are a Regal store or warehouse of its own. */
export const OWN_STORES = /РЕГАЛ|^СКЛАД\b/i

/** An entry of PlusMinus's partner directory (`partners.json`, keyed by the partner as a document names it). */
export interface PartnerEntry { БУЛСТАТ?: string; ИНДДС?: string; АДРЕС?: string; ГРАД?: string }

/** A Bulgarian ЕИК is 9 or 13 digits (an ЕГН 10); a foreign partner's ИНДДС is no ЕИК and stays its VAT number. */
function partnerIds(p: PartnerEntry | undefined): { company_id?: string; vat_id?: string; address?: string; city?: string } {
  if (!p) return {}
  const eik = String(p.БУЛСТАТ ?? '').replace(/\s/g, '')
  const vat = String(p.ИНДДС ?? '').replace(/\s/g, '')
  const clean = (v?: string) => v?.replace(/\s+/g, ' ').trim() || undefined
  return {
    company_id: /^(\d{9}|\d{10}|\d{13})$/.test(eik) ? eik : undefined,
    vat_id: vat || undefined,
    address: clean(p.АДРЕС),
    city: clean(p.ГРАД),
  }
}

/**
 * A PlusMinus goods receipt (`СТ`) as a supplier's bill: the supplier is the partner, the buyer the org, a line is
 * the article, its quantity and its price (the cost, without VAT). A returned line stays on the bill with its
 * minus, so the bill's net is the receipt's. The receipt states no VAT (its header's is 0): the bill charges
 * `vatRate`, the rate every purchase of these stores carries.
 *
 * The receipt names its partner only. `partner` is that partner's entry of PlusMinus's directory (`partners.json`):
 * with its ЕИК the supplier is matched by number, where a name two contacts share is matched by none.
 */
export function plusminusReceiptToBillExtraction(
  doc: PlusMinusDocument, buyer: OrgIdentity, vatRate = 20, partner?: PartnerEntry,
): DocumentExtraction {
  const h = doc.header || {}
  const line_items: ExtractedLineItem[] = (doc.lines || [])
    .filter(l => (num(l.quantity) ?? 0) !== 0)
    .map(l => {
      const quantity = num(l.quantity) ?? 0
      const unit_price = num(l.price) ?? 0
      return {
        description: lineItemName(l),
        quantity,
        unit: l.measure || undefined,
        unit_price,
        vat_rate: vatRate,
        total: round(num(l.sum) ?? quantity * unit_price, 2),
      }
    })
  const net = round(line_items.reduce((s, l) => s + (l.total ?? 0), 0), 2)
  const vat = round(net * vatRate / 100, 2)
  return {
    document_number: h.docNumber ? String(h.docNumber) : undefined,
    issue_date: pmDate(h.docDate),
    currency: 'EUR',
    exchange_rate: 1,
    supplier: { name: stripPartnerPrefix(h.partner), ...partnerIds(partner) },
    customer: { name: buyer.name, company_id: buyer.eik, vat_id: buyer.vatNumber, address: buyer.address, city: buyer.city },
    line_items,
    vat_total: vat,
    gross_total: round(net + vat, 2),
    doc_kind: 'invoice',
  }
}
