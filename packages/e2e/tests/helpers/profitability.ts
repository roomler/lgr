import { apiGet, apiLogin, apiPost, type ApiSession } from './api'
import { okJson } from './bills'

/**
 * FR-34 (#1324): a profitability fixture of its own, for `profitability.spec.ts`. The seed has sales of its own but
 * no cash sale, no tagged customer and no delivery from a supplier, so the spec makes them through the API, all
 * named by one stamp and found by their ids (`productFilter.ids`, the page's „Products" filter, #1341):
 *
 * - article A, tag `tagA`; article B, tags `tagB` AND `tagA` (a line under two tags counts in both, FR-34.5);
 *   articles P01..P12, no tag, so the report has 14 articles (paged at 10: 4 on page 2);
 * - a supplier's delivery of A (10 at 4.00) and B (10 at 12.00), confirmed: the cost of their sales;
 * - an invoice to a customer tagged `clientTag`: A 3 × 10.00, B 2 × 20.00, issued;
 * - a cash sale with no customer: A 1 × 10.00 and P01..P12 1 × 1.00 .. 12.00 (no stock: `allowNegativeStock`).
 *
 * Revenue: A 40, B 40, the P's 78; 158 in all. By article tag: `tagA` 80 (A and B), `tagB` 40, "(no tag)" 78.
 */
export interface ProfitFixture {
  session: ApiSession
  stamp: string
  /** The SKU prefix every article of the fixture has. */
  prefix: string
  /** The fixture's fourteen articles: the report's product filter (`productFilter.ids`). */
  productIds: string[]
  tagA: string
  tagB: string
  clientTag: string
  customerName: string
  supplierName: string
}

const id = (doc: any): string => String(doc?._id ?? doc?.id)
const today = () => new Date().toISOString().slice(0, 10)

export async function seedProfitability(): Promise<ProfitFixture> {
  const session = await apiLogin()
  const stamp = String(Date.now())
  const prefix = `E2E-PRF-${stamp}`
  const tagA = `prf-a-${stamp}`
  const tagB = `prf-b-${stamp}`
  const clientTag = `prf-c-${stamp}`
  const customerName = `E2E Prf Customer ${stamp}`
  const supplierName = `E2E Prf Supplier ${stamp}`

  const { warehouses } = await apiGet(session, '/warehouse/warehouse?size=1000')
  const warehouse = (warehouses || []).find((w: any) => w.isDefault) || warehouses?.[0]
  if (!warehouse) throw new Error('the seed has no warehouse')

  const product = async (suffix: string, tags: string[], price: number) =>
    (await okJson(await apiPost(session, '/warehouse/product', {
      sku: `${prefix}-${suffix}`, name: `E2E Profit ${prefix}-${suffix}`, category: 'Test', type: 'goods', unit: 'pcs',
      sellingPrice: price, taxRate: 20, tags,
    }))).product
  const a = await product('A', [tagA], 10)
  const b = await product('B', [tagB, tagA], 20)
  const others: any[] = []
  for (let i = 1; i <= 12; i++) others.push(await product(`P${String(i).padStart(2, '0')}`, [], i))

  const supplier = (await okJson(await apiPost(session, '/invoicing/contact', { type: 'supplier', companyName: supplierName }))).contact
  const customer = (await okJson(await apiPost(session, '/invoicing/contact', {
    type: 'customer', companyName: customerName, tags: [clientTag], email: `prf-${stamp}@test.com`, paymentTermsDays: 0,
    addresses: [{ type: 'billing', street: 'ul. Vitosha 1', city: 'Sofia', postalCode: '1000', country: 'BG', isDefault: true }],
  }))).contact

  const receipt = (await okJson(await apiPost(session, '/warehouse/movement', {
    type: 'receipt', date: new Date().toISOString(), toWarehouseId: warehouse._id, contactId: id(supplier),
    lines: [
      { productId: id(a), quantity: 10, unitCost: 4, totalCost: 40 },
      { productId: id(b), quantity: 10, unitCost: 12, totalCost: 120 },
    ],
    totalAmount: 160, notes: 'e2e profitability',
  }))).stockMovement
  await okJson(await apiPost(session, `/warehouse/movement/${id(receipt)}/confirm`, {}))

  const line = (p: any, quantity: number, unitPrice: number) => ({
    productId: id(p), warehouseId: warehouse._id, description: p.name, quantity, unitPrice, taxRate: 20,
    taxAmount: quantity * unitPrice * 0.2, lineTotal: quantity * unitPrice * 1.2,
  })
  const invoice = (await okJson(await apiPost(session, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: id(customer), issueDate: today(), currency: 'EUR',
    lines: [line(a, 3, 10), line(b, 2, 20)], subtotal: 70, taxTotal: 14, total: 84, paymentMethod: 'bank_transfer',
  }))).invoice
  await okJson(await apiPost(session, `/invoices/${id(invoice)}/send`, {}))

  const cashLines = [line(a, 1, 10), ...others.map((p, i) => line(p, 1, i + 1))]
  const subtotal = cashLines.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
  await okJson(await apiPost(session, '/invoices', {
    type: 'cash_sale', direction: 'outgoing', issueDate: today(), currency: 'EUR', lines: cashLines,
    subtotal, taxTotal: subtotal * 0.2, total: subtotal * 1.2, paymentMethod: 'cash',
    // The P articles have no stock: the report counts the sale, not what was on the shelf.
    allowNegativeStock: true,
  }))

  const productIds = [a, b, ...others].map(id)
  return { session, stamp, prefix, productIds, tagA, tagB, clientTag, customerName, supplierName }
}

/** The run the page makes, through the API: the base rows and the totals the page must show. */
export async function runProfitability(f: ProfitFixture, groupBy: string[], extra: Record<string, unknown> = {}): Promise<any> {
  return okJson(await apiPost(f.session, '/reports/profitability/run', {
    params: { period: { preset: 'this_month' }, groupBy, productFilter: { ids: f.productIds }, ...extra },
    locale: 'en',
  }))
}

/** The page's address for the fixture's articles, grouped by `groupBy`. */
export function profitabilityUrl(f: ProfitFixture, groupBy: string[]): string {
  return `/reports/profitability?groupBy=${groupBy.join(',')}&productFilter.ids=${f.productIds.join(',')}`
}

/** A figure as the grid prints it (`1,234.50`, `12.5%`), as a number. */
export function figureValue(text: string): number {
  return Number(text.replace(/[^\d.,-]/g, '').replace(/,/g, ''))
}
