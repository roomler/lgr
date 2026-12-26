import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { getRepos } from 'services/context'
import { createAuditEntry, diffChanges } from 'services/biz/audit-log.service'
import { clientCreate, clientUpdate } from 'services/biz/server-owned'
import { buildSearchFilter } from 'services/biz/search.utils'
import { listContactId } from 'services/biz/list-contact-filter'
import { findDraftsFirstPage } from 'services/biz/drafts-first'
import { putsDraftsFirst } from 'config/list-sorts'
import { numberYear } from 'services/biz/org-day'
import { dateLeavesNumberYear } from 'services/biz/number-year-lock'

function mapPaymentOrderBody(body: any) {
  const mapped = { ...body }
  // Map UI type values to schema enum
  if (mapped.type === 'outgoing') mapped.type = 'payment'
  if (mapped.type === 'incoming') mapped.type = 'receipt'
  // Map UI field names to schema field names
  if (mapped.selectedInvoiceIds) {
    mapped.invoiceIds = mapped.selectedInvoiceIds
    delete mapped.selectedInvoiceIds
  }
  // bankAccount (free text) → remove, use bankAccountId if provided
  delete mapped.bankAccount
  return mapped
}

/** The year is the order's date's in the org's zone; with no date, the org's day's (#1402). */
async function getNextOrderNumber(orgId: string, day: unknown): Promise<string> {
  const r = getRepos()
  const year = await numberYear(orgId, day)
  const prefix = `PO-${year}-`
  const orders = await r.paymentOrders.findMany(
    { orgId, orderNumber: { $regex: `^${prefix}` } } as any,
    { orderNumber: -1 },
  )
  if (!orders.length) return `${prefix}00001`
  const currentNum = parseInt(orders[0].orderNumber.replace(prefix, ''), 10)
  return `${prefix}${String(currentNum + 1).padStart(5, '0')}`
}

// A PUT never carries `orgId`: a document does not move between orgs (FR-20.7). `updateInOrg`
// drops it too; this answers 422 instead of ignoring it. What else a body may not choose (the
// fields the server sets) is refused in the handlers: `services/biz/server-owned.ts`.
// FR-32.18 (#797): a create declares its body as an object. Its values are the model's to judge: the document goes
// through `clientCreate` and the model's validators, and a value the model refuses answers 422 naming the field.
const createBody = t.Object({}, { additionalProperties: true })
const updateBody = t.Object({ orgId: t.Optional(t.Never()) }, { additionalProperties: true })

export const paymentOrderController = new Elysia({ prefix: '/org/:orgId/invoicing/payment-order' })
  .use(AppAuthService)
  .get('/', async ({ params, query }) => {
    const r = getRepos()

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10
    // The grid's # column is `number`, which the rows below carry: sort on the stored `orderNumber`, and on it, the
    // highest first, when no sort is named (owner, 2026-12-08). The rows had no `number` and the column stood empty.
    const sortBy = !query.sortBy || query.sortBy === 'number' ? 'orderNumber' : (query.sortBy as string)
    const sortOrder = (query.sortOrder as string) === 'desc' ? -1 : ((query.sortOrder as string) === 'asc' ? 1 : -1)

    const filter: Record<string, any> = { orgId: params.orgId }
    if (query.search) {
      const searchFilter = buildSearchFilter(query.search as string, ['orderNumber', 'description'])
      Object.assign(filter, searchFilter)
    }
    // Owner, 2026-12-08: one contact's orders (`list-contact-filter`: what is no id finds none).
    const contactId = listContactId(query.contactId)
    if (contactId) filter.contactId = contactId
    // The list's Status filter: the list has always sent it, and the route ignored it until 2026-12-08. A value the
    // model does not know finds nothing.
    if (typeof query.status === 'string' && query.status) filter.status = query.status

    // #1296 (owner, 2026-12-15): under the number, in either order, the drafts first (`config/list-sorts#DRAFTS_FIRST`).
    const result = putsDraftsFirst('paymentOrders', sortBy)
      ? await findDraftsFirstPage(r.paymentOrders, filter, { [sortBy]: sortOrder }, page, size)
      : await r.paymentOrders.findAll(filter, { page, size, sort: { [sortBy]: sortOrder } })

    // Manual batch lookups to replace .populate()
    const contactIds = new Set<string>()
    const bankAccountIds = new Set<string>()
    for (const m of result.items) {
      if ((m as any).contactId) contactIds.add((m as any).contactId)
      if ((m as any).bankAccountId) bankAccountIds.add((m as any).bankAccountId)
    }

    const [contacts, bankAccounts] = await Promise.all([
      contactIds.size > 0 ? r.contacts.findMany({ orgId: params.orgId, id: { $in: [...contactIds] } } as any) : [],
      bankAccountIds.size > 0 ? r.bankAccounts.findMany({ orgId: params.orgId, id: { $in: [...bankAccountIds] } } as any) : [],
    ])

    const contactMap = new Map(contacts.map(c => [c.id, c]))
    const bankAccountMap = new Map(bankAccounts.map(b => [b.id, b]))

    const paymentOrders = result.items.map((m: any) => {
      const contact = m.contactId ? contactMap.get(m.contactId) : null
      const bank = m.bankAccountId ? bankAccountMap.get(m.bankAccountId) : null
      const contactName = contact
        ? ((contact as any).companyName || [(contact as any).firstName, (contact as any).lastName].filter(Boolean).join(' ') || '')
        : ''
      const bankAccountName = bank ? ((bank as any).name || (bank as any).iban || (bank as any).accountNumber || '') : ''
      // Map type back to UI-friendly values
      const type = m.type === 'payment' ? 'outgoing' : m.type === 'receipt' ? 'incoming' : m.type
      return {
        ...m,
        number: m.orderNumber,
        contactName,
        bankAccountName,
        type,
      }
    })
    return { paymentOrders, total: result.total, page: result.page, size: result.size }
  }, { isSignIn: true })
  .get('/:id', async ({ params, status }) => {
    const r = getRepos()
    const item = await r.paymentOrders.findByIdInOrg(params.id, params.orgId)
    if (!item) return status(404, { message: 'Not found' })
    return { paymentOrder: item }
  }, { isSignIn: true })
  .post('/', async ({ params, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const mapped = mapPaymentOrderBody(clientCreate('PaymentOrder', body, { orgId: params.orgId, createdBy: user.id, status: 'draft' }))
    const orderNumber = await getNextOrderNumber(params.orgId, (mapped as { date?: unknown }).date)
    const item = await r.paymentOrders.create({ ...mapped, orgId: params.orgId, createdBy: user.id, orderNumber } as any)

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'create', module: 'invoicing', entityType: 'payment_order', entityId: item.id, entityName: orderNumber })

    return { paymentOrder: item }
  }, { isSignIn: true, body: createBody })
  .put('/:id', async ({ params, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const existing = await r.paymentOrders.findByIdInOrg(params.id, params.orgId)
    if (!existing) return status(404, { message: 'Not found' })
    // #1402: its date stays in its number's year (`number-year-lock.ts`).
    const leaves = await dateLeavesNumberYear(params.orgId, existing.orderNumber, (existing as { date?: unknown }).date, (body as { date?: unknown }).date)
    if (leaves) return status(422, leaves)
    const mapped = mapPaymentOrderBody(clientUpdate('PaymentOrder', body, existing))
    const item = await r.paymentOrders.updateInOrg(params.id, params.orgId, mapped as any, {}, { validate: true })
    if (!item) return status(404, { message: 'Not found' })

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'update', module: 'invoicing', entityType: 'payment_order', entityId: params.id, entityName: (existing as any)?.orderNumber, changes: existing ? diffChanges(existing as any, item as any) : undefined })

    return { paymentOrder: item }
  }, { isSignIn: true, body: updateBody })
  .delete('/:id', async ({ params, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const existing = await r.paymentOrders.findByIdInOrg(params.id, params.orgId)
    if (!existing) return status(404, { message: 'Not found' })
    await r.paymentOrders.deleteInOrg(params.id, params.orgId)

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'delete', module: 'invoicing', entityType: 'payment_order', entityId: params.id, entityName: (existing as any)?.orderNumber })

    return { success: true }
  }, { isSignIn: true })
  .post('/:id/execute', async ({ params, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const item = await r.paymentOrders.findByIdInOrg(params.id, params.orgId)
    if (!item) return status(404, { message: 'Payment order not found' })
    if (item.status === 'executed')
      return status(400, { message: 'Payment order is already executed' })

    const updated = await r.paymentOrders.updateInOrg(params.id, params.orgId, {
      status: 'executed',
      executedAt: new Date(),
      executedBy: user.id,
    } as any, {}, { validate: true })

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'execute', module: 'invoicing', entityType: 'payment_order', entityId: params.id, entityName: item.orderNumber })

    return { paymentOrder: updated }
  }, { isSignIn: true })
