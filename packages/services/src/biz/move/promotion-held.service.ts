/**
 * What lgrai.app held of an org when a promotion made it the home, and what of it was deleted here since (FR-20.84,
 * #1691).
 *
 * The audited import inserts each document of a replaced server's export that lgrai.app does not have. One it had
 * and a person deleted after the promotion looks the same as one that is new from the site, so the flip keeps the
 * ids. They are lgrai.app's own: right for a server of any version, and for one whose journal is broken and which
 * sends every document it has.
 *
 * ⚠ **A sale of the site is never taken for a deleted one.** lgrai.app deletes only what is not final: a draft, a
 * sale that never got its number or its УНП, a movement that moved nothing. So each id is kept with whether it could
 * still go then, and a document the site finished since (a draft it issued, a sale it printed) is the site's: it
 * comes in, whatever became of the unfinished one here.
 */
import { randomUUID } from 'node:crypto'
import type { ClientSession, mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import { OrgMove, PromotionHeld } from 'db/models'
import { logger } from '../../logger/logger.js'
import { isPendingNumber } from '../cash-register/pending-number.js'
import { idKey } from '../replication/pages.js'

type ObjectId = mongo.ObjectId
type Doc = Record<string, any>

/** The kinds the import inserts, but for the audit trail, which nobody deletes from. */
export const HELD_COLLECTIONS: readonly string[] = ['contacts', 'productcategories', 'products', 'warehouses', 'tags', 'possessions', 'invoices', 'stockmovements', 'docfiles', 'files']
/** Ids in one row: about a third of a megabyte. */
const PART = 20_000

/** A movement that moved stock on the site: `confirmMovement` leaves `completed`, older ones say `confirmed`. */
export const APPLIED: ReadonlySet<string> = new Set(['completed', 'confirmed'])

/**
 * A document's id as the import's rows and the review name it: an ObjectId's hex, a string as it is.
 * ⚠ Not `idKey`, whose `o:` prefix is the replication's own: a session posted under it, or a review
 * looking a sale up by its hex, would find nothing.
 */
export const keyOf = (id: unknown): string => ((id as { _bsontype?: string } | null | undefined)?._bsontype === 'ObjectId' ? String(id) : typeof id === 'string' ? id : idKey(id))

/** The fields `canStillGo` reads. */
const READS: Readonly<Record<string, Record<string, 1>>> = {
  invoices: { status: 1, invoiceNumber: 1, completedAt: 1, 'register.unp': 1, 'register.legacy': 1 },
  stockmovements: { status: 1 },
}

/** Whether a person, or the till, could still remove the document: a draft, a sale without its number or its УНП, a contact. */
export function canStillGo(coll: string, doc: Doc): boolean {
  if (coll === 'stockmovements') return !APPLIED.has(String(doc.status))
  if (coll !== 'invoices') return true
  // #1617: a sale with a УНП is never removed, whatever else it lacks.
  if (doc.register?.unp) return false
  if (doc.status === 'draft' || isPendingNumber(doc.invoiceNumber)) return true
  return !!doc.register && !doc.completedAt && !doc.register.legacy
}

/** Where the copy stood: each page the server sent moves it. */
interface Position { watermark: number | null; journalEpoch: number | null; lastPageAt: number | null }
export async function positionOf(orgId: ObjectId, session?: ClientSession): Promise<Position> {
  const at: any = await mongoose.connection.db!.collection('mirror_state').findOne({ orgId }, { projection: { watermark: 1, journalEpoch: 1, lastPageAt: 1 }, ...(session ? { session } : {}) })
  return { watermark: at?.watermark ?? null, journalEpoch: at?.journalEpoch ?? null, lastPageAt: at?.lastPageAt ? new Date(at.lastPageAt).getTime() : null }
}
const samePosition = (a: Position, b: Position) => a.watermark === b.watermark && a.journalEpoch === b.journalEpoch && a.lastPageAt === b.lastPageAt

export interface HeldList { at: Date; documents: number; position: Position; list: string }

/**
 * The list of what lgrai.app holds of the org now, before the flip. Null, and an error in the log, when it cannot be
 * made: a promotion is the way out of a lost server and never waits for it. The import then lists what it cannot tell.
 *
 * ⚠ Only of a promotion that has not flipped (`verifying`), and never in place of another: a process that comes late would
 * list lgrai.app as it is after the flip, without what was deleted since. Each making is a list of its own, and the flip
 * names the one it was made with, so what a late one still writes is read by nobody.
 */
export async function keepHeld(m: { _id: ObjectId; orgId: ObjectId }): Promise<HeldList | null> {
  try {
    if (!(await OrgMove.exists({ _id: m._id, state: 'verifying' }))) return null
    const position = await positionOf(m.orgId)
    const list = randomUUID()
    let documents = 0
    for (const coll of HELD_COLLECTIONS) {
      let part = 0
      const ids: Record<'open' | 'final', unknown[]> = { open: [], final: [] }
      const put = async (kind: 'open' | 'final') => {
        if (!ids[kind].length) return
        await PromotionHeld.create({ orgId: m.orgId, moveId: m._id, list, coll, part: part++, open: kind === 'open', ids: ids[kind] })
        ids[kind] = []
      }
      for await (const doc of mongoose.connection.db!.collection(coll).find({ orgId: m.orgId }, { projection: READS[coll] ?? { _id: 1 } })) {
        const kind = canStillGo(coll, doc) ? 'open' : 'final'
        ids[kind].push(doc._id)
        documents++
        if (ids[kind].length >= PART) await put(kind)
      }
      await put('open')
      await put('final')
    }
    return { at: new Date(), documents, position, list }
  } catch (e: any) {
    logger.error({ orgId: String(m.orgId), moveId: String(m._id), err: e?.message ?? String(e) }, 'Promotion: the list of what lgrai.app held could not be made; an import of the server\'s export will list what it cannot tell from a deleted document')
    return null
  }
}

/** In the flip's transaction: false when the copy moved since the list was made, which must be made again. */
export async function stillHeld(orgId: ObjectId, list: HeldList, session: ClientSession): Promise<boolean> {
  return samePosition(await positionOf(orgId, session), list.position)
}

/** `deleted_here`: lgrai.app held it and no longer does. `maybe_deleted_here`: no list says whether it did. */
export type DeletedHere = 'deleted_here' | 'maybe_deleted_here'

export interface HeldAtPromotion {
  /** Why a document lgrai.app does not have NOW was deleted here since, or null when it was not. */
  deleted(coll: string, doc: Doc): Promise<DeletedHere | null>
}

export async function heldAtPromotion(moveId: ObjectId): Promise<HeldAtPromotion> {
  const list = (await OrgMove.findById(moveId, { held: 1 }).lean())?.held?.list
  const known = !!list
  const kept = new Map<string, Promise<Map<string, boolean>>>()
  /** Of one kind: each id then held, and whether it could still go. */
  const of = (coll: string) => {
    let ids = kept.get(coll)
    if (!ids) {
      ids = (async () => {
        const out = new Map<string, boolean>()
        for (const p of (await PromotionHeld.find({ moveId, list, coll }).lean()) as any[]) for (const id of p.ids) out.set(keyOf(id), p.open)
        return out
      })()
      kept.set(coll, ids)
    }
    return ids
  }
  return {
    async deleted(coll, doc) {
      if (!HELD_COLLECTIONS.includes(coll)) return null
      const finished = (coll === 'invoices' || coll === 'stockmovements') && !canStillGo(coll, doc)
      // A till session is never deleted here.
      if (!known) return finished || coll === 'possessions' ? null : 'maybe_deleted_here'
      const open = (await of(coll)).get(keyOf(doc._id))
      if (open === undefined) return null
      // Not final here then, final at the site now: the site finished it, and lgrai.app removed only the unfinished one.
      return open && finished ? null : 'deleted_here'
    },
  }
}
