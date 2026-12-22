import { seesBills } from 'services/biz/access/partition'
import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { getRepos } from 'services/context'
import { lookupCompany, takesEuCheck } from 'services/biz/company-lookup.service'
import { VAT_LOOKUP_UNAVAILABLE, checksVatThroughCloud, lookupThroughCloud } from 'services/biz/relay/vat-relay.service'
import { moneySign } from 'services/biz/money-sign'
import { createAuditEntry, diffChanges } from 'services/biz/audit-log.service'
import { buildContactListFilter } from 'services/biz/contact-list-filter'
import { upsertTags } from 'services/biz/tag.service'
import { pickerContacts } from 'services/biz/contact-picker.service'
import { contactUsage } from 'services/biz/contact-usage.service'
import { contactHoldingNumber } from 'services/biz/contact-duplicate.service'
import { Invoice, StockMovement } from 'db/models'
import { COMPANY_LOOKUP_SOURCES } from 'config/company-lookup-sources'
import { cleanContactAliases, MAX_CONTACT_ALIASES, MAX_CONTACT_ALIAS_LENGTH } from 'config/contact-aliases'
import { QUOTE_TYPES } from 'config/constants'
import { listProjection } from 'config/list-rows'
import { MAX_REPRESENTATIVE_LENGTH } from 'config/party-identity'

/**
 * Email is optional, and an empty box is how a form says "none". `format: 'email'` alone
 * rejects `''`, so every contact saved without an email used to answer 422 — read by users as
 * "email is required".
 *
 * The `error` text is what a rejected value is told: a union's own message is TypeBox's
 * "Expected union value", which says nothing about email.
 */
const optionalEmail = t.Optional(t.Union(
  [t.Literal(''), t.String({ format: 'email' })],
  { error: 'Expected a valid email address (or leave it empty)' },
))

/**
 * A contact's other names („Also known as", FR-28.12). The bounds only keep a careless client from storing a
 * document's worth of text; what is stored is `cleanContactAliases` of what came.
 */
const otherNames = t.Optional(t.Array(
  t.String({ maxLength: MAX_CONTACT_ALIAS_LENGTH }),
  { maxItems: MAX_CONTACT_ALIASES, error: `Expected at most ${MAX_CONTACT_ALIASES} other names, each up to ${MAX_CONTACT_ALIAS_LENGTH} characters` },
))

/**
 * The МОЛ (FR-25a), a person's name: bounded so a careless client cannot store a document's worth of text, and stored
 * trimmed (`trimmedRepresentative`). ⚠ Named in each body, or `t.Object` drops it and answers 200.
 */
const representativeField = t.Optional(t.String({ maxLength: MAX_REPRESENTATIVE_LENGTH }))

/** The МОЛ as it is stored: trimmed; undefined when the body does not carry it. */
const trimmedRepresentative = (v: string | undefined) => (typeof v === 'string' ? v.trim() : undefined)

/** #1497: why a Bulgarian source gave no company, for a client that shows the API's own message. */
const BG_SOURCE_SAYS = {
  eik_bg_unavailable: 'eik.bg did not answer about this number; its monthly limit may be used up. Look it up in the Commercial Register instead.',
  registry_unavailable: 'The Commercial Register is not answering right now. Try again in a minute, or look the number up in eik.bg.',
  not_in_registry: 'The Commercial Register does not have this number: it holds traders, not schools or municipalities. Look it up in eik.bg.',
} as const

/** The statuses in which a document still owes. */
const OWING_STATUSES = ['sent', 'partially_paid', 'overdue', 'received'] as const

/** The most rows the Open Balance list sends. Its count and its total are always of them all. */
export const UNPAID_LIST_MAX = 500

/**
 * The contact's documents that still owe: what the contact form's Open Balance button sums, and what the list
 * behind it shows. One reader, so the figure on the button and the rows under it cannot disagree.
 */
function owingDocuments(orgId: string, contactId: string, user: unknown, fields: string) {
  // FR-26.6: without `purchases` the contact's bills are no part of what they are shown.
  const side = seesBills(user as any) ? {} : { direction: 'outgoing' }
  return Invoice.find({
    orgId,
    contactId,
    ...side,
    status: { $in: [...OWING_STATUSES] },
    // An issued quote (a proforma, an offer) is `sent` and owes nothing (FR-22.22).
    type: { $nin: [...QUOTE_TYPES] },
  } as any).select(fields).lean()
}

/** A document's stored amount as it counts in a sum (#447): a credit note's is owed TO the contact. */
const signed = (inv: any, amount: unknown): number => moneySign(inv.type) * (Number(amount) || 0)

/** What a document still owes, signed. */
function owedBy(inv: any): number {
  return signed(inv, inv.amountDue ?? (inv.total - (inv.amountPaid || 0)))
}

/** What the documents owe together, in their one currency; no figure when they are in several. */
function openBalanceOf(docs: any[]): { openBalance: number | null; currency: string | null; mixedCurrency: boolean } {
  let sum = 0
  let mixedCurrency = false
  let currency: string | null = null
  for (const inv of docs) {
    sum += owedBy(inv)
    const c = inv.currency || null
    if (currency == null) currency = c
    else if (c && c !== currency) mixedCurrency = true
  }
  return { openBalance: mixedCurrency ? null : +sum.toFixed(2), currency: mixedCurrency ? null : currency, mixedCurrency }
}

/** #1502: the refusal of a second contact of one company: it names the one on file, which the form shows. */
function contactExists({ contact: { _id, ...known }, number }: NonNullable<Awaited<ReturnType<typeof contactHoldingNumber>>>) {
  const name = known.companyName || [known.firstName, known.lastName].filter(Boolean).join(' ')
  return {
    code: 'contact_exists',
    message: `${number} is already the number of the contact „${name}“`,
    number,
    contact: { ...known, _id: String(_id), name },
  }
}

export const contactController = new Elysia({ prefix: '/org/:orgId/invoicing/contact' })
  .use(AppAuthService)
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    // The list's search, type and tags (FR-34.21: one builder, which a report's contact filter shares).
    const { filter, searched } = buildContactListFilter(orgId, query)

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10

    // FR-22.25: a document's partner picker asks for its side first, by recent use. Opt-in, and
    // never when the caller sorts: the contacts list keeps its own columns' sort. A typed search
    // lists the side first by name (owner, 2026-12-08): recent use ranks only the list the box
    // opens on.
    const prefer = query.prefer === 'customer' || query.prefer === 'supplier' ? query.prefer : null
    // FR-30.7: `fields=list` (the list and the pickers) answers rows, without the notes and the search mirrors.
    const select = listProjection('contacts', query.fields)
    if (prefer && !query.sortBy && size > 0) {
      // FR-30.12: a type-ahead (`count=none`) counts nothing.
      const result = await pickerContacts(orgId, filter, prefer, page, size, select, {
        ...(query.count === 'none' ? { count: false as const } : {}),
        ...(searched ? { byName: true } : {}),
      })
      return { contacts: result.items, ...result }
    }

    // A request that names no sort lists by the company's name, A to Z (owner, 2026-12-08; it was the newest first),
    // through `{ orgId, companyName }`. A sort named without an order runs descending, as it always did.
    const sortBy = (query.sortBy as string) || 'companyName'
    const sortOrder = (query.sortOrder as string) === 'desc' ? -1 : ((query.sortOrder as string) === 'asc' ? 1 : (query.sortBy ? -1 : 1))

    const result = await r.contacts.findAll(filter, { page, size, sort: { [sortBy]: sortOrder }, ...(query.count === 'none' ? { count: false as const } : {}) }, { select })
    return { contacts: result.items, ...result }
  }, { isSignIn: true })
  .post(
    '/',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      // #1502: one company, one contact. The answer names the one on file, which the form shows.
      const onFile = await contactHoldingNumber(orgId, body)
      if (onFile) return status(409, contactExists(onFile))

      // An empty email means none: store nothing rather than ''. The same for other names and the МОЛ: none, no field.
      const { email, aliases, representative, ...rest } = body
      const names = cleanContactAliases(aliases, rest.companyName)
      const mol = trimmedRepresentative(representative)
      const contact = await r.contacts.create({ ...rest, ...(email ? { email } : {}), ...(names.length ? { aliases: names } : {}), ...(mol ? { representative: mol } : {}), orgId } as any)
      await upsertTags(orgId, 'contact', body.tags)

      createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'invoicing', entityType: 'contact', entityId: contact.id, entityName: (contact as any).companyName || (contact as any).firstName })

      return { contact }
    },
    {
      isSignIn: true,
      body: t.Object({
        type: t.Union([
          t.Literal('customer'),
          t.Literal('supplier'),
          t.Literal('both'),
        ]),
        companyName: t.Optional(t.String()),
        firstName: t.Optional(t.String()),
        lastName: t.Optional(t.String()),
        email: optionalEmail,
        phone: t.Optional(t.String()),
        mobile: t.Optional(t.String()),
        website: t.Optional(t.String()),
        taxId: t.Optional(t.String()),
        taxNumber: t.Optional(t.String()),
        vatNumber: t.Optional(t.String()),
        registrationNumber: t.Optional(t.String()),
        currency: t.Optional(t.String()),
        paymentTermsDays: t.Optional(t.Number()),
        creditLimit: t.Optional(t.Number()),
        discount: t.Optional(t.Number()),
        notes: t.Optional(t.String()),
        // FR-25a: the МОЛ. ⚠ Named here, or `t.Object` drops it and answers 200.
        representative: representativeField,
        tags: t.Optional(t.Array(t.String())),
        aliases: otherNames,
        isActive: t.Optional(t.Boolean()),
        addresses: t.Optional(t.Array(t.Object({
          type: t.Optional(t.String()),
          street: t.Optional(t.String()),
          street2: t.Optional(t.String()),
          city: t.Optional(t.String()),
          state: t.Optional(t.String()),
          postalCode: t.Optional(t.String()),
          country: t.Optional(t.String()),
          isDefault: t.Optional(t.Boolean()),
        }))),
        bankDetails: t.Optional(t.Array(t.Object({
          bankName: t.String(),
          accountNumber: t.String(),
          iban: t.Optional(t.String()),
          swift: t.Optional(t.String()),
          currency: t.String(),
          isDefault: t.Optional(t.Boolean()),
        }))),
      }),
    },
  )
  .get('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const contact = await r.contacts.findOne({ id, orgId } as any)
    if (!contact) return status(404, { message: 'Contact not found' })

    return { contact }
  }, { isSignIn: true })
  // Summary counts for Contact form smart buttons (Invoices / Open Balance / Movements)
  .get('/:id/summary', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    // FR-26.6: without `purchases` the contact's bills are no part of what they are shown.
    const side = seesBills(user as any) ? {} : { direction: 'outgoing' }

    const [documents, receipts, unpaid, movementCount] = await Promise.all([
      // FR-23: the two counts, not a `$ne` on the type, which would fetch every document the contact has.
      Invoice.countDocuments({ orgId, contactId: id, ...side } as any),
      Invoice.countDocuments({ orgId, type: { $in: ['payment_receipt', 'payment_storno'] }, contactId: id, ...side } as any),
      owingDocuments(orgId, id, user, 'type amountDue total amountPaid currency'),
      StockMovement.countDocuments({ orgId, contactId: id } as any),
    ])

    return { invoiceCount: documents - receipts, ...openBalanceOf(unpaid), movementCount }
  }, { isSignIn: true })
  // The documents behind the Open Balance button, each with what it still owes: the summary's own reader, so the
  // rows add up to the button's figure. The longest due first.
  // Owner, 2026-12-08: what names the contact, kind by kind; the delete asks it first (`contact-usage.service.ts`).
  .get('/:id/usage', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!await getRepos().contacts.findByIdInOrg(id, orgId)) return status(404, { message: 'Contact not found' })
    return { usage: await contactUsage(orgId, id, user) }
  }, { isSignIn: true })
  .get('/:id/unpaid', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const time = (d: unknown) => (d ? new Date(d as any).getTime() : 0)
    const owing = (await owingDocuments(orgId, id, user, 'type direction invoiceNumber issueDate dueDate status total amountDue amountPaid currency'))
      .map((inv: any) => ({ inv, due: +owedBy(inv).toFixed(2) }))
      // Issued, with nothing left to pay (a document of 0): it owes nothing, and adds nothing to the sum.
      .filter(d => d.due !== 0)
      .sort((a, b) => time(a.inv.dueDate ?? a.inv.issueDate) - time(b.inv.dueDate ?? b.inv.issueDate))

    return {
      documents: owing.slice(0, UNPAID_LIST_MAX).map(({ inv, due }) => ({
        _id: String(inv._id),
        type: inv.type,
        direction: inv.direction,
        invoiceNumber: inv.invoiceNumber,
        issueDate: inv.issueDate,
        dueDate: inv.dueDate,
        status: inv.status,
        currency: inv.currency,
        // Signed like `due`, so a row reads total − paid = due whatever its type.
        total: +signed(inv, inv.total).toFixed(2),
        amountPaid: +signed(inv, inv.amountPaid).toFixed(2),
        due,
      })),
      count: owing.length,
      ...openBalanceOf(owing.map(d => d.inv)),
    }
  }, { isSignIn: true })
  .put(
    '/:id',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      const existing = await r.contacts.findOne({ id, orgId } as any)
      if (!existing) return status(404, { message: 'Contact not found' })

      // #1508: the numbers after this save, against the ones stored: a field the body does not carry stays.
      const stored = { taxId: existing.taxId, taxNumber: existing.taxNumber, vatNumber: existing.vatNumber }
      const onFile = await contactHoldingNumber(orgId, {
        taxId: body.taxId ?? stored.taxId, taxNumber: body.taxNumber ?? stored.taxNumber, vatNumber: body.vatNumber ?? stored.vatNumber,
      }, stored)
      if (onFile) return status(409, contactExists(onFile))

      // Other names are stored cleaned, against the name the contact will have after this save. A body that does
      // not carry them leaves them as they are; an empty list clears them.
      const names = body.aliases === undefined ? undefined : cleanContactAliases(body.aliases, body.companyName ?? (existing as any).companyName)
      // The МОЛ is stored trimmed; `''` clears it, as it does every text field of the form.
      const mol = trimmedRepresentative(body.representative)
      const contact = await r.contacts.updateInOrg(id, orgId, { ...body, ...(names ? { aliases: names } : {}), ...(mol !== undefined ? { representative: mol } : {}) } as any)
      await upsertTags(orgId, 'contact', body.tags)

      createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'invoicing', entityType: 'contact', entityId: id, entityName: (contact as any).companyName || (contact as any).firstName, changes: diffChanges(existing as any, contact as any) })

      return { contact }
    },
    {
      isSignIn: true,
      body: t.Object({
        type: t.Optional(t.Union([
          t.Literal('customer'),
          t.Literal('supplier'),
          t.Literal('both'),
        ])),
        companyName: t.Optional(t.String()),
        firstName: t.Optional(t.String()),
        lastName: t.Optional(t.String()),
        email: optionalEmail,
        phone: t.Optional(t.String()),
        mobile: t.Optional(t.String()),
        website: t.Optional(t.String()),
        taxId: t.Optional(t.String()),
        taxNumber: t.Optional(t.String()),
        vatNumber: t.Optional(t.String()),
        registrationNumber: t.Optional(t.String()),
        currency: t.Optional(t.String()),
        paymentTermsDays: t.Optional(t.Number()),
        creditLimit: t.Optional(t.Number()),
        discount: t.Optional(t.Number()),
        notes: t.Optional(t.String()),
        // FR-25a: the МОЛ. ⚠ Named here, or `t.Object` drops it and answers 200.
        representative: representativeField,
        tags: t.Optional(t.Array(t.String())),
        aliases: otherNames,
        isActive: t.Optional(t.Boolean()),
        addresses: t.Optional(t.Array(t.Object({
          type: t.Optional(t.String()),
          street: t.Optional(t.String()),
          street2: t.Optional(t.String()),
          city: t.Optional(t.String()),
          state: t.Optional(t.String()),
          postalCode: t.Optional(t.String()),
          country: t.Optional(t.String()),
          isDefault: t.Optional(t.Boolean()),
        }))),
        bankDetails: t.Optional(t.Array(t.Object({
          bankName: t.String(),
          accountNumber: t.String(),
          iban: t.Optional(t.String()),
          swift: t.Optional(t.String()),
          currency: t.String(),
          isDefault: t.Optional(t.Boolean()),
        }))),
      }),
    },
  )
  .get('/lookup/:vatNumber', async ({ params: { orgId, vatNumber }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    // B37: a server with no key of its own asks the cloud for an EU number, over its link. A Bulgarian
    // number stays here, as does every number on the cloud.
    if (checksVatThroughCloud() && takesEuCheck(vatNumber)) {
      const r = await lookupThroughCloud(orgId, vatNumber)
      if ('reason' in r) return status(503, { code: 'lookup_unavailable', reason: r.reason, message: VAT_LOOKUP_UNAVAILABLE[r.reason] })
      if (!r.company.isValid) return status(404, { message: 'Company not found' })
      return { company: r.company }
    }
    const company = await lookupCompany(vatNumber, query.source)
    // #1497: a Bulgarian source over its limit, or down, is not "not found"; either way the other one may answer.
    if (!company.isValid && company.reason) {
      const said = { reason: company.reason, message: BG_SOURCE_SAYS[company.reason] }
      return company.unavailable ? status(503, { code: 'lookup_unavailable', ...said }) : status(404, said)
    }
    if (!company.isValid && company.unavailable) {
      return status(503, { code: 'lookup_unavailable', message: 'EU VAT numbers cannot be checked on this server. A Bulgarian EIK still can be.' })
    }
    if (!company.isValid) return status(404, { message: 'Company not found' })
    return { company }
  }, {
    isSignIn: true,
    // Where a Bulgarian number is looked up; without it (an older client), the Commercial Register.
    query: t.Object({ source: t.Optional(t.Union(COMPANY_LOOKUP_SOURCES.map(s => t.Literal(s)))) }),
  })
  .delete('/:id', async ({ params: { orgId, id }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const existing = await r.contacts.findOne({ id, orgId } as any)
    if (!existing) return status(404, { message: 'Contact not found' })
    const entityName = (existing as any)?.companyName || (existing as any)?.firstName

    // Owner, 2026-12-08: for good, only a contact nothing names. The count is taken again here, whatever the dialog
    // was shown: a record may have named it since.
    if (query.permanent === 'true') {
      const usage = await contactUsage(orgId, id, user)
      if (!usage.deletable) {
        return status(409, { code: 'contact_in_use', message: `${entityName} is named by ${usage.total} record(s): deactivate it instead`, usage })
      }
      if (!await r.contacts.deleteInOrg(id, orgId)) return status(404, { message: 'Contact not found' })
      createAuditEntry({ orgId, userId: user.id, action: 'delete', module: 'invoicing', entityType: 'contact', entityId: id, entityName })
      return { message: 'Contact deleted', deleted: true }
    }

    await r.contacts.updateInOrg(id, orgId, { isActive: false, deactivatedAt: new Date() } as any)

    createAuditEntry({ orgId, userId: user.id, action: 'deactivate', module: 'invoicing', entityType: 'contact', entityId: id, entityName })

    return { message: 'Contact deactivated' }
  }, { isSignIn: true, query: t.Object({ permanent: t.Optional(t.String()) }) })
