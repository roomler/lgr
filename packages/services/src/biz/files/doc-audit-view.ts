/**
 * The Files app's list and audit trail as one person may read them (#1556): which document a file booked, or lost to, is
 * named to who reads documents of that kind. The entry stays, and says that there is one.
 */
import { DocFile, Invoice, StockMovement } from 'db/models'
import { mongoose } from 'db/connection'
import { grantOf } from '../access/evaluate.js'
import { ALREADY_HERE, supersededFor } from '../doc-import/duplicate-view.js'
import { mayRead, mayReadMovements, type ImportActor } from '../doc-import/target-access.js'

/** What names a document in an entry of this trail (`doc-pipeline`, `doc-delete`). */
const NAMES = new Set(['id', 'number', 'supersededBy', 'voidedInvoices', 'reversedMovements'])
/** What stands there for a role that may not see which. */
export const HIDDEN = 'a document your role may not see'

interface Change { field?: string; oldValue?: unknown; newValue?: unknown }
interface Entry { entityType?: string; entityId?: unknown; changes?: Change[] }

const said = (change: Change, reads: boolean): Change => {
  if (reads || !change.field || !NAMES.has(change.field)) return change
  const words = change.field === 'supersededBy' ? ALREADY_HERE : HIDDEN
  return { ...change, oldValue: change.oldValue ? words : change.oldValue, newValue: change.newValue ? words : change.newValue }
}

/** Which kinds of document this person reads; `every`: all of them, so nothing has to be looked up. */
function kindsOf(user: ImportActor) {
  const movements = mayReadMovements(user)
  const invoices = [{ type: 'invoice', direction: 'outgoing' }, { type: 'proforma', direction: 'outgoing' }, { type: 'invoice', direction: 'incoming' }].every(d => mayRead(user, d))
  return { movements, invoices, every: grantOf(user).all || (movements && invoices) }
}
const validIds = (ids: unknown[]): string[] => [...new Set(ids.map(String))].filter(id => mongoose.isValidObjectId(id))
interface Kind { target: string; mapped: { type?: string; direction?: string } }
/** What kind each of these files is by its own analysis. One that does not say it (a file uploaded anew has none) is left out. */
async function kindsSaidBy(orgId: string, ids: unknown[]): Promise<Map<string, Kind>> {
  const files = await DocFile.find({ orgId, _id: { $in: validIds(ids) } })
    .select('analysis.target analysis.direction analysis.mapped.type analysis.mapped.direction').lean<{ _id: unknown; analysis?: any }[]>()
  return new Map(files.flatMap(({ _id, analysis: a }): [string, Kind][] => {
    const direction = a?.mapped?.direction ?? a?.direction ?? (a?.target === 'cash_sale' ? 'outgoing' : undefined)
    return a?.target === 'movement' || (a?.target && direction) ? [[String(_id), { target: a.target, mapped: { type: a.mapped?.type, direction } }]] : []
  }))
}
const invoicesOf = (orgId: string, ids: unknown[]) => Invoice.find({ orgId, _id: { $in: validIds(ids) } }).select('type direction').lean<any[]>()

/**
 * The rows of the Files list as this person may read them: what a file booked, by the documents themselves, and the
 * number it lost to, by the kind of the file. The row's state still says that there is one.
 */
export async function filesListFor<T extends { _id: unknown; status?: string; committedIds?: unknown[]; supersededBy?: string; handIds?: unknown[]; handApart?: unknown[] }>(user: ImportActor, orgId: string, rows: T[]): Promise<T[]> {
  const kinds = kindsOf(user)
  if (kinds.every) return rows
  const booked = rows.flatMap(r => r.committedIds ?? [])
  const [invoices, movements, files] = await Promise.all([
    booked.length ? invoicesOf(orgId, booked) : [],
    booked.length && kinds.movements ? StockMovement.find({ orgId, _id: { $in: validIds(booked) } }).select('_id').lean<any[]>() : [],
    kindsSaidBy(orgId, rows.filter(r => r.supersededBy).map(r => r._id)),
  ])
  const reads = new Set([...invoices.filter(i => mayRead(user, i)), ...movements].map(d => String(d._id)))
  return rows.map(r => {
    const row = r.committedIds?.length ? { ...r, committedIds: r.committedIds.filter(id => reads.has(String(id))), ...(r.handIds ? { handIds: r.handIds.filter(id => reads.has(String(id))) } : {}), ...(r.handApart ? { handApart: undefined } : {}) } : r
    return supersededFor(user, row, files.get(String(r._id)))
  })
}

export async function filesAuditFor<T extends { auditLogs: Entry[] }>(user: ImportActor, orgId: string, page: T): Promise<T> {
  const kinds = kindsOf(user)
  if (kinds.every) return page

  const naming = page.auditLogs.filter(e => e.entityType === 'DocFile' && e.changes?.some(c => NAMES.has(String(c.field))))
  const newOf = (e: Entry, field: string) => e.changes?.find(c => c.field === field)?.newValue
  const [files, booked] = await Promise.all([
    kindsSaidBy(orgId, naming.map(e => e.entityId)),
    invoicesOf(orgId, naming.map(e => newOf(e, 'id')).filter(Boolean)),
  ])
  const invoices = new Map(booked.map(i => [String(i._id), i]))
  /**
   * The kind of the document an entry names: what the entry itself says it booked, for the file may be gone or read again
   * as something else since, and only then what the file's analysis says. A kind nobody can tell is told to who reads all.
   */
  const readsOne = (e: Entry): boolean => {
    const file = files.get(String(e.entityId)), target = newOf(e, 'target') ?? file?.target
    if (target === 'movement') return kinds.movements
    const named = invoices.get(String(newOf(e, 'id'))) ?? (target === 'cash_sale' ? { type: 'cash_sale', direction: 'outgoing' } : file?.target === 'movement' ? undefined : file?.mapped)
    return !!named && mayRead(user, named)
  }
  return {
    ...page,
    auditLogs: page.auditLogs.map(e => (e.entityType !== 'DocFile' || !e.changes?.length ? e : {
      ...e,
      // An undo names each kind in a field of its own.
      changes: e.changes.map(c => said(c, c.field === 'reversedMovements' ? kinds.movements : c.field === 'voidedInvoices' ? kinds.invoices : readsOne(e))),
    })),
  }
}
