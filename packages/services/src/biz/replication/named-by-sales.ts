/**
 * FR-20.51, B41: what a repair of lgrai.app's copy keeps beside an issued sale it keeps. A reconcile deletes every
 * document the home no longer has; a contact, an article or a till session that an issued sale in the copy names
 * stays, so that the home's import of lgrai.app's kept sales can book that sale.
 *
 * Each is decided by one lookup within the org, served by an index of `invoices`: `{ orgId, contactId }` for a
 * contact, `{ orgId, direction, 'lines.productId' }` for an article, and the partial `{ orgId, 'register.sessionId' }`
 * for a till session.
 */
import type { mongo } from 'mongoose'
import { PENDING_NUMBER } from '../cash-register/pending-number.js'

/** For each collection whose documents an issued sale keeps, the field of an invoice that names one. */
export const NAMED_BY_SALES: Readonly<Record<string, string>> = {
  contacts: 'contactId',
  products: 'lines.productId',
  possessions: 'register.sessionId',
}

/** The filter of the org's issued invoices that name `id` of `coll` (as `issuedSale` reads one), or null. */
export function salesNaming(orgId: unknown, coll: string, id: unknown): Record<string, unknown> | null {
  const field = NAMED_BY_SALES[coll]
  if (!field) return null
  return { orgId, [field]: id, status: { $ne: 'draft' }, invoiceNumber: { $type: 'string', $not: new RegExp(`^${PENDING_NUMBER}`) } }
}

/** The number of an issued sale in the copy that names `id` of `coll`, or null when none does. */
export async function namedBySale(db: mongo.Db, session: mongo.ClientSession, orgId: unknown, coll: string, id: unknown): Promise<string | null> {
  const filter = salesNaming(orgId, coll, id)
  if (!filter) return null
  const sale = await db.collection('invoices').findOne(filter, { session, projection: { invoiceNumber: 1 } })
  return sale ? String(sale.invoiceNumber) : null
}
