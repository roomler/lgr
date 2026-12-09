/**
 * FR-20.51, B41: what a repair of lgrai.app's copy keeps beside an issued sale it keeps. A reconcile deletes every
 * document the home no longer has; a contact, an article, a till session or a store that an issued sale in the copy
 * names stays, so that the home's import of lgrai.app's kept sales can book that sale.
 *
 * A contact, an article and a till session are each decided by one lookup within the org, served by an index of
 * `invoices`: `{ orgId, contactId }` for a contact, `{ orgId, direction, 'lines.productId' }` for an article, and the
 * partial `{ orgId, 'register.sessionId' }` for a till session. No index serves a store, and none is added: a page
 * that deletes a store reads once which of the stores it deletes the org's issued invoices name (`storesNamedBySales`).
 * A product category is not kept: a kept article keeps its category's name on itself.
 */
import type { mongo } from 'mongoose'
import { PENDING_NUMBER } from '../cash-register/pending-number.js'

/** For each collection whose documents an issued sale keeps, the field of an invoice that names one. */
export const NAMED_BY_SALES: Readonly<Record<string, string>> = {
  contacts: 'contactId',
  products: 'lines.productId',
  possessions: 'register.sessionId',
}

/** The collection of the stores that an issued sale keeps, on a line (`lines.warehouseId`) or as its register's store. */
export const STORES = 'warehouses'

/** The filter of the org's issued invoices, as `issuedSale` reads one. */
const issuedInvoices = (orgId: unknown): Record<string, unknown> => ({ orgId, status: { $ne: 'draft' }, invoiceNumber: { $type: 'string', $not: new RegExp(`^${PENDING_NUMBER}`) } })

/** The filter of the org's issued invoices that name `id` of `coll` (as `issuedSale` reads one), or null. */
export function salesNaming(orgId: unknown, coll: string, id: unknown): Record<string, unknown> | null {
  const field = NAMED_BY_SALES[coll]
  if (!field) return null
  return { ...issuedInvoices(orgId), [field]: id }
}

/**
 * Of the stores `ids`, those that an issued invoice of the org names on a line or as its register's store, each with
 * the number of one such invoice. One read of the org's issued invoices, and none for no ids.
 */
export async function storesNamedBySales(db: mongo.Db, session: mongo.ClientSession, orgId: unknown, ids: unknown[]): Promise<Map<string, string>> {
  const named = new Map<string, string>()
  if (!ids.length) return named
  const rows = await db.collection('invoices').aggregate([
    { $match: { ...issuedInvoices(orgId), $or: [{ 'lines.warehouseId': { $in: ids } }, { 'register.warehouseId': { $in: ids } }] } },
    { $project: { _id: 0, invoiceNumber: 1, store: { $concatArrays: [{ $ifNull: ['$lines.warehouseId', []] }, [{ $ifNull: ['$register.warehouseId', null] }]] } } },
    { $unwind: '$store' },
    { $match: { store: { $in: ids } } },
    { $group: { _id: '$store', number: { $first: '$invoiceNumber' } } },
  ], { session }).toArray()
  for (const r of rows) named.set(String(r._id), String(r.number))
  return named
}

/** The number of an issued sale in the copy that names `id` of `coll`, or null when none does. */
export async function namedBySale(db: mongo.Db, session: mongo.ClientSession, orgId: unknown, coll: string, id: unknown): Promise<string | null> {
  const filter = salesNaming(orgId, coll, id)
  if (!filter) return null
  const sale = await db.collection('invoices').findOne(filter, { session, projection: { invoiceNumber: 1 } })
  return sale ? String(sale.invoiceNumber) : null
}
