import { mongoose } from 'db/connection'
import { DuplicateError } from 'dal'

/**
 * #1805: a create or a rename met a unique index that another row of the same list holds, said to the person.
 *
 * A row a list "deletes" is only made inactive, since documents still name it, and it keeps its name: the category
 * „Болтове" deleted last year refuses a new „Болтове", and the pickers do not show it. The person was told a 500.
 *
 * One answer for every list, a 409 with a code. The name is never given over: a deleted row may be what a document, a
 * report or an old restore names, so it is neither renamed nor brought back by a create. The person chooses another
 * name, or makes the deleted row active again themselves, where a page lets them (`back`).
 *
 * Asked only once the index has refused (`spa-fallback.ts`), so it holds for two creates at once, and no route asks.
 */
export interface TakenList {
  /** The list as the menu names it (`nav.<list>` in the locales). A list with no page has none, and is said in English. */
  list?: string
  /** The same in English, for the server's own sentence. */
  label: string
  /** The fields of its unique indexes that a person gives. */
  fields: readonly string[]
  /** A page opens the inactive row and makes it active again. */
  back?: true
  /** A row deleted another way than by `isActive: false`. */
  gone?: (row: Record<string, unknown>) => boolean
}

/** Every model with a unique index a person's own word can meet, whose deleted or switched-off rows stay (by model name). */
export const TAKEN_LISTS: Readonly<Record<string, TakenList>> = {
  ProductCategory: { list: 'categories', label: 'Categories', fields: ['name'], back: true },
  Warehouse: { list: 'warehouses', label: 'Warehouses', fields: ['code'], back: true },
  Product: { list: 'products', label: 'Products', fields: ['sku'], back: true },
  FiscalDevice: { list: 'devices', label: 'Devices', fields: ['deviceNumber'], back: true },
  Employee: { list: 'employees', label: 'Employees', fields: ['employeeNumber'], back: true, gone: row => row.status === 'terminated' },
  Account: { list: 'accounts', label: 'Accounts', fields: ['code'], back: true },
  BankAccount: { list: 'bankAccounts', label: 'Bank Accounts', fields: ['accountNumber'], back: true },
  // The Users page does not show who was deactivated.
  User: { list: 'users', label: 'Users & Roles', fields: ['username', 'email'] },
  PriceList: { label: 'Price lists', fields: ['name'] },
  OperationType: { label: 'Operation types', fields: ['code'] },
  StockLot: { label: 'Lots', fields: ['name'] },
  PaymentTerm: { label: 'Payment terms', fields: ['name'] },
  FiscalPosition: { label: 'Fiscal positions', fields: ['name'] },
  Journal: { label: 'Journals', fields: ['code'] },
  POSPaymentMethod: { label: 'Payment methods', fields: ['code'] },
  Workstation: { label: 'Workstations', fields: ['code'] },
}

export interface NameTaken {
  /** `name_taken_by_deleted`: a deleted or inactive row holds it. `name_taken`: an active one. */
  code: 'name_taken' | 'name_taken_by_deleted'
  message: string
  field: string
  value: string
  list?: string
  /** The inactive row can be opened and made active again. */
  back: boolean
}

/** The model and the key a duplicate key is about: the repository's `DuplicateError`, or the driver's error. */
function collision(err: unknown): { model: string; key: Record<string, unknown> } | null {
  if (err instanceof DuplicateError) return { model: err.entity, key: err.fields }
  const e = err as { code?: unknown; keyValue?: unknown; message?: unknown } | null
  if (e?.code !== 11000 || !e.keyValue || typeof e.keyValue !== 'object') return null
  const collection = /\bcollection: [^.\s]+\.(\S+)/.exec(String(e.message ?? ''))?.[1]
  const model = Object.keys(TAKEN_LISTS).find(name => mongoose.models[name]?.collection.collectionName === collection)
  return model ? { model, key: e.keyValue as Record<string, unknown> } : null
}

/** Is this a duplicate key of one of the lists above? Asks nothing of the database. */
export function isNameTaken(err: unknown): boolean {
  const met = collision(err)
  return !!met && !!met.key.orgId && !!TAKEN_LISTS[met.model]?.fields.some(f => met.key[f] !== undefined)
}

/** What to tell the person. Null when it is no such refusal, or the row that holds the name could not be read. */
export async function nameTaken(err: unknown): Promise<NameTaken | null> {
  if (!isNameTaken(err)) return null
  const { model, key } = collision(err)!
  const { list, label, fields, back, gone } = TAKEN_LISTS[model]
  const field = fields.find(f => key[f] !== undefined)!
  let row: Record<string, unknown> | null
  try {
    row = await mongoose.models[model].findOne(key, { isActive: 1, status: 1 }).lean<Record<string, unknown>>().exec()
  } catch {
    return null
  }
  const deleted = !!row && (gone ? gone(row) : row.isActive === false)
  const value = String(key[field]).slice(0, 200)
  const wayBack = deleted && !!back
  return {
    code: deleted ? 'name_taken_by_deleted' : 'name_taken',
    message: `"${value}" is already used by ${deleted ? 'a deleted or inactive' : 'another'} record in ${label}. ${wayBack ? 'Choose another one, or open that record and make it active again.' : 'Choose another one.'}`,
    field, value, ...(list ? { list } : {}), back: wayBack,
  }
}
