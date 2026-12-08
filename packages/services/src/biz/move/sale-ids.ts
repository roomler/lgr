/**
 * B31 (R10): the ids of an org's issued sales (FR-20.51), which a move back held by a difference of their digests
 * compares. lgrai.app asks the server for them in its answer to the server's own drain report (`need: 'sales'`, at
 * most once in ten minutes, only of the collections whose digests differ), and names the issued sales its copy holds
 * that the server's ids lack. Ids only: no number, amount or name travels for this.
 *
 * The server's move worker reads with it; lgrai.app reads its own copy beside it (`move-back.service.ts`).
 */
import type { mongo } from 'mongoose'
import { ISSUED_SALE_FIELDS, issuedSale } from '../replication/issued-sales.js'

/** The collections that hold issued sales. */
export const SALE_COLLECTIONS: readonly string[] = Object.keys(ISSUED_SALE_FIELDS)

/**
 * The most ids one answer carries, of every collection asked together. The answer rides a drain report, a call that
 * waits 30 s, over the uplink that carries the journal's pages (up to 4 MiB each, `PAGE_BYTES`): 50,000 ids are about
 * 1.3 MB of JSON, a third of one page. A server that holds more sends none and says so, and the wait then says what
 * it says without them: the collections that differ.
 */
export const SALE_IDS_MAX = 50_000

/** The server's answer: the ids per collection asked, or `over`, the most it sends, when it holds more. */
export type SaleIds = { ids?: Record<string, string[]>; over?: number }

/** The ids of the org's issued sales in those of `colls` that hold sales, or that there are more than `max`. */
export async function issuedSaleIds(db: mongo.Db, orgId: mongo.ObjectId, colls: readonly unknown[], max = SALE_IDS_MAX): Promise<SaleIds> {
  const ids: Record<string, string[]> = {}
  let n = 0
  for (const coll of SALE_COLLECTIONS.filter(c => colls.includes(c))) {
    ids[coll] = []
    for await (const doc of db.collection(coll).find({ orgId }, { projection: ISSUED_SALE_FIELDS[coll] })) {
      if (issuedSale(coll, doc) === null) continue
      if (++n > max) return { over: max }
      ids[coll].push(String(doc._id))
    }
  }
  return { ids }
}
