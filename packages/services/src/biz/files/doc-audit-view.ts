/**
 * The Files app's audit trail as one person may read it (#1556): which document a file booked, or lost to, is named to
 * who reads documents of that kind. The entry stays, and says that there is one.
 */
import { DocFile } from 'db/models'
import { mongoose } from 'db/connection'
import { grantOf } from '../access/evaluate.js'
import { ALREADY_HERE } from '../doc-import/duplicate-view.js'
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

export async function filesAuditFor<T extends { auditLogs: Entry[] }>(user: ImportActor, orgId: string, page: T): Promise<T> {
  const movements = mayReadMovements(user)
  const [sales, quotes, bills] = [{ type: 'invoice', direction: 'outgoing' }, { type: 'proforma', direction: 'outgoing' }, { type: 'invoice', direction: 'incoming' }].map(d => mayRead(user, d))
  if (grantOf(user).all || (movements && sales && quotes && bills)) return page

  const ids = page.auditLogs.filter(e => e.entityType === 'DocFile' && e.changes?.some(c => NAMES.has(String(c.field)))).map(e => String(e.entityId))
  const files: any[] = await DocFile.find({ orgId, _id: { $in: [...new Set(ids)].filter(id => mongoose.isValidObjectId(id)) } } as any)
    .select('analysis.target analysis.direction analysis.mapped.type analysis.mapped.direction').lean()
  const analyses = new Map(files.map(f => [String(f._id), f.analysis]))
  /** The kind the file's own analysis says it is; one that is gone says nothing, and is told to nobody but who reads all. */
  const readsOne = (id: unknown): boolean => {
    const a = analyses.get(String(id))
    if (!a?.target) return false
    return a.target === 'movement' ? movements : mayRead(user, a.target === 'cash_sale' ? { type: 'cash_sale', direction: 'outgoing' } : a.mapped ?? { direction: a.direction })
  }
  return {
    ...page,
    auditLogs: page.auditLogs.map(e => (e.entityType !== 'DocFile' || !e.changes?.length ? e : {
      ...e,
      // An undo names each kind in a field of its own.
      changes: e.changes.map(c => said(c, c.field === 'reversedMovements' ? movements : c.field === 'voidedInvoices' ? sales && quotes && bills : readsOne(e.entityId))),
    })),
  }
}
