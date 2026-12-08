import { mongoose } from 'db/connection'
import { Contact } from 'db/models'
import { refLeaves } from 'db/plugins/reference-guard'
import { seesBills, seesOrders } from './access/partition.js'

/**
 * What names a contact, kind by kind (owner, 2026-12-08). Deleting a contact asks this first: a contact nothing names
 * may be deleted for good, and one that anything names is deactivated, as every delete did until then (`isActive:
 * false`, so the records that name it still read it).
 *
 * Every reference counts, and they are found from the schemas, not listed by hand: each model's `ref: 'Contact'` paths
 * (`refLeaves`, the reference guard's own reader). A model added later is counted the day it is added, so no kind of
 * record is missed. Documents are told apart by type and direction; a model this does not name yet is counted as
 * `other`, with its model name. The delete counts again just before it deletes, but the two are separate steps: a
 * document made out to the contact in that same instant is not caught.
 *
 * What the caller may not learn of stays unnamed (FR-27.6, `access/partition.ts`): a role without bills is not told of
 * a contact's bills, nor one without orders of its orders and reservations. They count all the same, in one `hidden`
 * row, so a delete for good is still refused over them and the person is told why.
 */

/** The kinds, in the order they are shown. */
export const CONTACT_USAGE_KINDS = [
  'sales_invoice', 'sales_credit_note', 'sales_debit_note', 'proforma', 'offer',
  'cash_sale', 'cash_storno', 'payment_receipt', 'payment_storno',
  'bill', 'purchase_credit_note', 'purchase_debit_note',
  'stock_movement', 'internal_order', 'external_order', 'reservation',
  'payment_order', 'cash_order', 'pos_transaction', 'journal_entry', 'analytic',
  'product_price', 'product_supplier', 'supplier_alias',
  'other', 'hidden',
] as const
export type ContactUsageKind = typeof CONTACT_USAGE_KINDS[number]

export interface ContactUsageRow {
  kind: ContactUsageKind
  count: number
  /** For `other`: the model (and a document's type) this does not name yet. */
  model?: string
}

export interface ContactUsage {
  rows: ContactUsageRow[]
  /** Every reference, the hidden ones included. */
  total: number
  /** Nothing names it: it may be deleted for good. */
  deletable: boolean
}

type Caller = Parameters<typeof seesBills>[0]

/** A document, by type and direction. */
const DOCUMENT_KINDS: Record<string, ContactUsageKind> = {
  'invoice/outgoing': 'sales_invoice',
  'credit_note/outgoing': 'sales_credit_note',
  'debit_note/outgoing': 'sales_debit_note',
  'invoice/incoming': 'bill',
  'credit_note/incoming': 'purchase_credit_note',
  'debit_note/incoming': 'purchase_debit_note',
}
/** A document whose type says it all. */
const TYPE_KINDS: Record<string, ContactUsageKind> = {
  proforma: 'proforma',
  offer: 'offer',
  cash_sale: 'cash_sale',
  cash_storno: 'cash_storno',
  payment_receipt: 'payment_receipt',
  payment_storno: 'payment_storno',
}
const MODEL_KINDS: Record<string, ContactUsageKind> = {
  StockMovement: 'stock_movement',
  Reservation: 'reservation',
  InternalOrder: 'internal_order',
  Order: 'external_order',
  PaymentOrder: 'payment_order',
  CashOrder: 'cash_order',
  POSTransaction: 'pos_transaction',
  JournalEntry: 'journal_entry',
  AccountingAnalytic: 'analytic',
  Product: 'product_price',
  ProductSupplier: 'product_supplier',
  SupplierProductAlias: 'supplier_alias',
}
const BILL_KINDS: ReadonlySet<ContactUsageKind> = new Set(['bill', 'purchase_credit_note', 'purchase_debit_note'])
const ORDER_KINDS: ReadonlySet<ContactUsageKind> = new Set(['internal_order', 'external_order', 'reservation'])

/** Each model that names a contact, with the paths that do. A query on an array's path matches its elements. */
function contactPaths(): Array<{ model: mongoose.Model<any>; paths: string[] }> {
  const out: Array<{ model: mongoose.Model<any>; paths: string[] }> = []
  for (const name of mongoose.modelNames()) {
    if (name === Contact.modelName) continue
    const model = mongoose.model(name)
    const leaves = refLeaves(model.schema).filter(l => l.ref === Contact.modelName)
    const paths = [...new Set(leaves.map(l => l.path.filter(s => s !== '*').join('.')))]
    if (paths.length) out.push({ model, paths })
  }
  return out
}

export async function contactUsage(orgId: string, contactId: string, caller: Caller): Promise<ContactUsage> {
  const org = new mongoose.Types.ObjectId(orgId)
  const id = new mongoose.Types.ObjectId(contactId)
  const found = new Map<string, ContactUsageRow>()
  const add = (kind: ContactUsageKind, count: number, model?: string) => {
    if (!count) return
    const key = model ? `${kind}:${model}` : kind
    const row = found.get(key) ?? { kind, count: 0, ...(model ? { model } : {}) }
    row.count += count
    found.set(key, row)
  }

  await Promise.all(contactPaths().map(async ({ model, paths }) => {
    const filter = { ...(model.schema.path('orgId') ? { orgId: org } : {}), $or: paths.map(p => ({ [p]: id })) }
    if (model.modelName === 'Invoice') {
      const groups: Array<{ _id: { type?: string; direction?: string }; n: number }> = await model.aggregate([
        { $match: filter },
        { $group: { _id: { type: '$type', direction: '$direction' }, n: { $sum: 1 } } },
      ]).exec()
      for (const g of groups) {
        const kind = DOCUMENT_KINDS[`${g._id.type}/${g._id.direction}`] ?? TYPE_KINDS[String(g._id.type)]
        if (kind) add(kind, g.n)
        else add('other', g.n, `Invoice:${g._id.type}`)
      }
      return
    }
    const n = await model.countDocuments(filter).exec()
    const kind = MODEL_KINDS[model.modelName]
    if (kind) add(kind, n)
    else add('other', n, model.modelName)
  }))

  const bills = seesBills(caller)
  const orders = seesOrders(caller)
  const shown = (kind: ContactUsageKind) => (bills || !BILL_KINDS.has(kind)) && (orders || !ORDER_KINDS.has(kind))
  const rows: ContactUsageRow[] = []
  let hidden = 0
  let total = 0
  for (const row of found.values()) {
    total += row.count
    if (shown(row.kind)) rows.push(row)
    else hidden += row.count
  }
  rows.sort((a, b) => CONTACT_USAGE_KINDS.indexOf(a.kind) - CONTACT_USAGE_KINDS.indexOf(b.kind) || String(a.model).localeCompare(String(b.model)))
  if (hidden) rows.push({ kind: 'hidden', count: hidden })
  return { rows, total, deletable: total === 0 }
}
