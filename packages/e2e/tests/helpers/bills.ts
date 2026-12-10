import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { activeContact, apiGet, apiLogin, apiPost } from './api'
import type { ApiSession } from './api'

/**
 * Every print of a bill's stock movements (`?doc=stock_receipt`) the page asks the server for, by the parameters that
 * name its prices: null where the request does not carry one, '' where it carries it empty (no price: owner, 2026-12-10).
 */
export function stockMovementPrintsAsked(page: Page): Array<{ priceLevel: string | null; priceLevels: string | null }> {
  const asked: Array<{ priceLevel: string | null; priceLevels: string | null }> = []
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.searchParams.get('doc') === 'stock_receipt') {
      asked.push({ priceLevel: url.searchParams.get('priceLevel'), priceLevels: url.searchParams.get('priceLevels') })
    }
  })
  return asked
}

/**
 * A supplier bill fixture for the bill-form specs: an article of its own (so no other spec's stock
 * or prices move with it), and a bill for it, received — it booked its goods.
 */

export async function okJson(res: Response) {
  const body = await res.json()
  expect(res.ok, JSON.stringify(body)).toBe(true)
  return body
}

export interface ReceivedBill {
  id: string
  number: string
  refs: { supplier: any; warehouse: any; product: any }
  /** The stock movements it booked, as its page reads them (`GET /invoices/:id`): none while it is a draft. */
  movements: Array<{ id: string; number: string }>
}

/**
 * The article is bought at 2.50 and billed at 2.75 × 12, into the default warehouse. Still a draft: the form's own
 * „Save and receive" can run on it, so it carries the supplier's number, which the form asks for before it receives.
 */
export async function draftBill(): Promise<ReceivedBill> {
  return makeBill(await apiLogin(), { reference: `E2E-${Date.now().toString(36)}` })
}

/** The same bill, received: it booked its goods, one stock movement into the default warehouse. */
export async function receivedBill(): Promise<ReceivedBill> {
  const s = await apiLogin()
  const bill = await makeBill(s)
  const received = await okJson(await apiPost(s, `/invoices/${bill.id}/receive`, {}))
  const { invoice } = await apiGet(s, `/invoices/${bill.id}`)
  const movements = (invoice?.stockMovements || []).map((m: any) => ({ id: String(m.id), number: String(m.number) }))
  return { ...bill, number: received.invoice.invoiceNumber, movements }
}

async function makeBill(s: ApiSession, extra: Record<string, unknown> = {}): Promise<ReceivedBill> {
  const stamp = Date.now().toString(36)
  const supplier = await activeContact(s, 'supplier')
  const warehouses = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses || []
  const warehouse = warehouses.find((w: any) => w.isDefault) || warehouses[0]
  expect(supplier && warehouse, 'the seed has an active supplier and a warehouse').toBeTruthy()
  const { product } = await okJson(await apiPost(s, '/warehouse/product', {
    sku: `E2E-BILL-${stamp}`, name: `E2E bill article ${stamp}`, category: 'General', type: 'goods', unit: 'pcs',
    purchasePrice: 2.5, sellingPrice: 4, taxRate: 20,
  }))
  const { invoice } = await okJson(await apiPost(s, '/invoices', {
    type: 'invoice', direction: 'incoming', contactId: supplier._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ productId: product._id, warehouseId: warehouse._id, description: product.name, quantity: 12, unit: 'pcs', unitPrice: 2.75, taxRate: 20 }],
    subtotal: 33, total: 39.6,
    ...extra,
  }))
  return { id: invoice.id || invoice._id, number: invoice.invoiceNumber, refs: { supplier, warehouse, product }, movements: [] }
}
