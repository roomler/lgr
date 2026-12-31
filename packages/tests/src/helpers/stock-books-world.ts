import { expect } from 'bun:test'
import type { Elysia } from 'elysia'
import { lineNet } from 'config/pos-totals'
import { JournalEntry, Org, PostingJob, Product, StockLevel, StockMovement } from 'db/models'
import { runPosting } from 'services/biz/postings/posting.service'
import { createTestContact, createTestProduct } from './factories'
import { TODAY, line } from './receipt-world'
import { tillWorld, type TillWorld } from './till-world'

/**
 * An organization with stock accounts, its goods and what its books say of them (#1881, #1885): goods come and go by bills,
 * sales and movements by hand, and the stock account is read beside the shelf.
 */

export const INVENTORY = 'a'.repeat(24), COGS = 'b'.repeat(24)
export const cents = (n: number) => Math.round((n + Math.sign(n) * 1e-9) * 100) / 100 || 0

/** A line: which article, how many, at what each. */
export type Goods = [article: number, quantity: number, cost: number]
export interface StockBooks extends TillWorld { articles: any[]; supplier: any; customer: any }

export async function stockBooks(app: Elysia, { autoPost = true, articles = 1 } = {}): Promise<StockBooks> {
  const w = await tillWorld(app, { device: false, stock: 0 })
  await Org.updateOne({ _id: w.org._id }, { $set: {
    'settings.inventory.defaultInventoryAccountId': INVENTORY, 'settings.inventory.defaultCOGSAccountId': COGS,
    'settings.inventory.autoPostJournalEntries': autoPost, 'settings.inventory.allowNegativeStock': false,
  } })
  await StockLevel.deleteMany({ orgId: w.org._id })
  const made = [w.product]
  for (let i = 1; i < articles; i++) made.push(await createTestProduct(w.org._id, { name: `Гайка ${i}`, sellingPrice: 5, taxRate: 20, unit: 'бр.' } as any))
  await Product.updateMany({ orgId: w.org._id }, { $set: { purchasePrice: 0 } })
  return {
    ...w, articles: made,
    supplier: await createTestContact(w.oid, { companyName: 'Доставчик ООД', type: 'supplier' } as any),
    customer: await createTestContact(w.oid, { companyName: 'Клиент ООД', type: 'customer' } as any),
  }
}

/** Every posting that is owed, made now, as the event after the commit does. */
export async function settle(w: StockBooks): Promise<void> {
  for (const j of await PostingJob.find({ orgId: w.org._id, state: { $ne: 'done' } }).sort({ _id: 1 }).lean<any[]>()) expect(await runPosting(w.orgId, j.postingKey, { force: true })).toBe('done')
}

/** What a document of these goods says: its lines and its totals. */
export function said(w: StockBooks, goods: Goods[]) {
  const lines = goods.map(([p, q, c]) => {
    const net = lineNet(q, c, 0, false).base
    return line(w, q, c, 20, { productId: String(w.articles[p]._id), discount: 0, taxAmount: cents(net * 0.2), lineTotal: cents(net * 1.2) })
  })
  const subtotal = cents(goods.reduce((s, [, q, c]) => s + lineNet(q, c, 0, false).base, 0)), taxTotal = cents(subtotal * 0.2)
  return { lines, subtotal, discountTotal: 0, taxTotal, total: cents(subtotal + taxTotal) }
}

export const ok = (r: { status: number; json: any }) => expect([r.status, r.json?.message]).toEqual([200, undefined])

/** A bill received (`incoming`) or an invoice issued: its id. */
export async function issue(w: StockBooks, incoming: boolean, goods: Goods[], extra: Record<string, unknown> = {}): Promise<string> {
  const made = await w.call('POST', '/invoices', {
    type: 'invoice', direction: incoming ? 'incoming' : 'outgoing', contactId: String((incoming ? w.supplier : w.customer)._id),
    issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', paymentMethod: 'bank_transfer', ...said(w, goods), ...extra,
  })
  ok(made)
  const id = String(made.json.invoice.id)
  ok(await w.call('POST', `/invoices/${id}/${incoming ? 'receive' : 'send'}`, { acknowledgeOverlap: true }))
  return id
}

const handLines = (w: StockBooks, goods: Goods[]) => goods.map(([p, quantity, unitCost]) => ({ productId: String(w.articles[p]._id), quantity, unitCost, totalCost: cents(quantity * unitCost) }))

/** A movement typed by hand and confirmed: its id. */
export async function byHand(w: StockBooks, type: 'receipt' | 'return', goods: Goods[], out = false, extra: Record<string, unknown> = {}): Promise<string> {
  const made = await w.call('POST', '/warehouse/movement', { type, date: TODAY(), totalAmount: 0, lines: handLines(w, goods), [out ? 'fromWarehouseId' : 'toWarehouseId']: String(w.warehouse._id), ...extra })
  ok(made)
  const id = String(made.json.stockMovement.id ?? made.json.stockMovement._id)
  ok(await w.call('POST', `/warehouse/movement/${id}/confirm`, { anotherDelivery: true }))
  return id
}
export const revert = (w: StockBooks, movementId: string) => w.call('POST', `/warehouse/movement/${movementId}/revert`, {})

/** Goods received by a bill or by hand, what corrects them and what takes them back. */
export async function receive(w: StockBooks, kind: 'bill' | 'hand', goods: Goods[]) {
  if (kind === 'hand') {
    const id = await byHand(w, 'receipt', goods)
    return { movementId: id, correct: (now: Goods[]) => w.call('PUT', `/warehouse/movement/${id}`, { lines: handLines(w, now) }), undo: () => revert(w, id) }
  }
  const id = await issue(w, true, goods)
  const m: any = await StockMovement.findOne({ orgId: w.org._id, invoiceId: id }).lean()
  return { movementId: String(m._id), correct: (now: Goods[]) => w.call('PUT', `/invoices/${id}`, said(w, now)), undo: () => w.call('POST', `/invoices/${id}/void`, {}) }
}
export type Received = Awaited<ReturnType<typeof receive>>

export const entries = (w: StockBooks) => JournalEntry.find({ orgId: w.org._id }).sort({ _id: 1 }).lean<any[]>()
/** Every entry by what it is in (posted, a draft, voided) and its amount. */
export const listed = async (w: StockBooks) => (await entries(w)).map(e => `${e.status[0]}${e.totalDebit}`).join(' ')
/** The stock account, drafts counted as if posted; every entry balances. */
export async function account(w: StockBooks): Promise<number> {
  let sum = 0
  for (const e of await entries(w)) {
    if (e.status === 'voided') continue
    expect(cents(e.lines.reduce((s: number, l: any) => s + l.debit - l.credit, 0))).toBe(0)
    for (const l of e.lines) if (String(l.accountId) === INVENTORY) sum += l.debit - l.credit
  }
  return cents(sum)
}
export const levels = (w: StockBooks) => StockLevel.find({ orgId: w.org._id }).lean<any[]>()
export const shelf = async (w: StockBooks) => cents((await levels(w)).reduce((s, l) => s + l.quantity * l.avgCost, 0))
export const held = async (w: StockBooks, article: number): Promise<number> => (await levels(w)).find(l => String(l.productId) === String(w.articles[article]._id))?.quantity ?? 0
/** What the account and the shelf come to, once every posting is made. */
export async function both(w: StockBooks): Promise<[number, number]> {
  await settle(w)
  return [await account(w), await shelf(w)]
}
