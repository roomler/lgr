import type { mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import { REPLICATION_META } from 'db/replication/meta.generated'
import { runItemPath } from './crypto.js'

/**
 * FR-25 §3.12: where personal data is sealed, and whether an org holds any.
 *
 * Its own module so that the vault (`personal-data.service.ts`), the restore (`restore.ts`) and the borders of a store's
 * server (FR-25 §3.11: a move's preflight, its import) read one list, with no import cycle between them.
 */

/** One sealed JSON on the document, or one on each entry of a list, under a path of its own. */
export type SealedLocation =
  | { path: string }
  | { list: string; value: string; pathOf: (entry: any) => string }

/** Where a model keeps sealed values. New sealed models join here, or a remap breaks them. */
export const SEALED_PATHS: Readonly<Record<string, readonly SealedLocation[]>> = {
  Employee: [{ path: 'personal' }],
  EmploymentContract: [{ path: 'pay' }],
  AbsenceEntry: [{ path: 'detail' }],
  Payslip: [{ path: 'sealed' }],
  PayrollRun: [{ path: 'filed' }, { list: 'sealedItems', value: 'sealed', pathOf: runItemPath }],
}

/** The model of the org's key row: one per org, wrapped by the KEK. */
export const KEY_MODEL = 'PersonalDataKey'

export function holdsValue(doc: any, location: SealedLocation): boolean {
  if ('path' in location) return !!doc?.[location.path]
  return (doc?.[location.list] ?? []).some((entry: any) => entry?.[location.value])
}

const collectionOf = (model: string): string => {
  const entry = (REPLICATION_META as Record<string, { collection: string }>)[model]
  if (!entry) throw new Error(`${model} has no replication entry`)
  return entry.collection
}

/**
 * FR-25 §3.11: the collections a store's server never holds: the key rows and every model that seals a person's data,
 * by collection name (what a move's copy names its sections by).
 */
export function personalDataCollections(): Record<string, string> {
  return Object.fromEntries([KEY_MODEL, ...Object.keys(SEALED_PATHS)].map(model => [collectionOf(model), model]))
}

/** A filter that matches a document of `model` holding at least one sealed value. */
function sealedFilter(model: string): Record<string, unknown> {
  return {
    $or: SEALED_PATHS[model].map(l => ('path' in l
      ? { [l.path]: { $exists: true, $nin: [null, ''] } }
      : { [`${l.list}.${l.value}`]: { $exists: true, $nin: [null, ''] } })),
  }
}

const orgOid = (orgId: unknown) => new mongoose.Types.ObjectId(String(orgId)) as unknown as mongo.ObjectId

/** The first sealed model in which the org holds a sealed value, or null. Read through the driver: no hook, no cast. */
export async function sealedValueHeldIn(orgId: unknown): Promise<string | null> {
  const db = mongoose.connection.db!
  for (const model of Object.keys(SEALED_PATHS)) {
    if (await db.collection(collectionOf(model)).findOne({ orgId: orgOid(orgId), ...sealedFilter(model) }, { projection: { _id: 1 } })) return model
  }
  return null
}

/**
 * FR-25 §3.11: the first model of personal data the org holds any document of (its key row, an employee, a contract, an
 * absence, a run or a payslip, sealed or not), or null.
 */
export async function personalDataHeldIn(orgId: unknown): Promise<string | null> {
  const db = mongoose.connection.db!
  for (const [collection, model] of Object.entries(personalDataCollections())) {
    if (await db.collection(collection).findOne({ orgId: orgOid(orgId) }, { projection: { _id: 1 } })) return model
  }
  return null
}
