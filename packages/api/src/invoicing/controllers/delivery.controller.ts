import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { createAuditEntry } from 'services/biz/audit-log.service'
import {
  DeliveryError, createCertificate, createDelivery, deliveriesOfDocument, stornoCertificate, stornoDelivery,
} from 'services/biz/deliveries/delivery.service'
import {
  certificatePrintSource, deliveryDetail, deliveryPrintSource, listCertificates, listDeliveries, type CompanionPrintSource,
} from 'services/biz/deliveries/delivery-read.service'
import { generateCompanionDocPDF } from 'reporting/pdf/companion-doc.pdf'
import { generateCompanionDocXLSX } from 'reporting/excel/companion-doc.excel'
import { buildCompanionData } from '../lib/companion-data.js'

/**
 * FR-35: deliveries of a sales document (DEL, each with its one handover protocol, PPP) and the certificates (CERT)
 * over them. The rules live in `services/biz/deliveries/` (`delivery.service.ts` writes, `delivery-read.service.ts`
 * reads); the access rules in `config/access/routes.ts` (`invoicing/deliveries`, `invoicing/delivery-certificates`,
 * `invoices/:id/deliveries`). The contract: `docs/fr/FR-35-deliveries.md` §4.
 */

type Status = (code: any, body: any) => any

function refused(status: Status, e: DeliveryError) {
  return status(e.statusCode, { code: e.code, message: e.message, ...(e.details || {}) })
}

/** Rethrow anything that is not a refusal of ours: the error handler says it (S-12). */
async function answer<T>(status: Status, work: () => Promise<T>) {
  try {
    return await work()
  } catch (e: unknown) {
    if (e instanceof DeliveryError) return refused(status, e)
    throw e
  }
}

const audit = (orgId: string, userId: string, action: 'create' | 'storno', entityType: 'delivery' | 'delivery_certificate', doc: { _id?: unknown; number?: string } | null | undefined) => {
  if (doc) createAuditEntry({ orgId, userId, action, module: 'invoicing', entityType, entityId: String(doc._id), entityName: doc.number })
}

/** Send a companion print as `GET invoicing/export/:id?doc=` does: named by its number, said in `x-document-number`. */
async function sendPrint(orgId: string, source: CompanionPrintSource, locale: string, format: string, set: any, status: Status) {
  const data = await buildCompanionData(orgId, source.invoice, source.kind, locale, source.number, source.over)
  set.headers['x-document-number'] = encodeURIComponent(data.number)
  if (format === 'xlsx') {
    const buffer = await generateCompanionDocXLSX(data)
    set.headers['content-type'] = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    set.headers['content-disposition'] = `attachment; filename="${data.number}.xlsx"`
    return new Response(buffer)
  }
  try {
    const buffer = await generateCompanionDocPDF(data)
    if (!buffer) return status(503, { message: 'PDF renderer unavailable' })
    set.headers['content-type'] = 'application/pdf'
    set.headers['content-disposition'] = `attachment; filename="${data.number}.pdf"`
    return new Response(buffer)
  } catch (e: any) {
    return status(503, { message: 'PDF export is temporarily unavailable. Use Excel export or retry.', detail: e?.message?.slice(0, 300) })
  }
}

const printQuery = t.Object({
  format: t.Optional(t.Union([t.Literal('pdf'), t.Literal('xlsx')])),
  locale: t.Optional(t.String()),
})

const reasonBody = t.Object({ reason: t.String({ minLength: 1, maxLength: 500 }) })

const NOT_FOUND = (what: string) => ({ code: 'not_found', message: `${what} not found` })

export const deliveryController = new Elysia({ prefix: '/org/:orgId/invoicing' })
  .use(AppAuthService)
  // ── Deliveries ──
  .get('/deliveries', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return listDeliveries(orgId, query)
  }, { isSignIn: true })
  .get('/deliveries/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return (await deliveryDetail(orgId, id)) ?? status(404, NOT_FOUND('Delivery'))
  }, { isSignIn: true })
  .post('/deliveries', async ({ params: { orgId }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return answer(status, async () => {
      const made = await createDelivery(orgId, user.id, body)
      audit(orgId, user.id, 'create', 'delivery', made.delivery)
      audit(orgId, user.id, 'create', 'delivery_certificate', made.certificate)
      return made
    })
  }, {
    isSignIn: true,
    body: t.Object({
      invoiceId: t.String(),
      date: t.Optional(t.String()),
      lines: t.Array(t.Object({ lineId: t.String(), quantity: t.Number() }), { maxItems: 2000 }),
      receivedBy: t.Optional(t.String({ maxLength: 200 })),
      note: t.Optional(t.String({ maxLength: 1000 })),
      withCertificate: t.Optional(t.Boolean()),
    }),
  })
  .post('/deliveries/:id/storno', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return answer(status, async () => {
      const done = await stornoDelivery(orgId, user.id, id, body.reason)
      audit(orgId, user.id, 'storno', 'delivery', done.delivery)
      audit(orgId, user.id, 'storno', 'delivery_certificate', done.certificate)
      return done
    })
  }, { isSignIn: true, body: reasonBody })
  // Its PPP: the delivery's own lines and quantities, never the document's.
  .get('/deliveries/:id/print', async ({ params: { orgId, id }, query, user, status, set }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const locale = query.locale || 'bg'
    const source = await deliveryPrintSource(orgId, id, locale)
    if (!source) return status(404, NOT_FOUND('Delivery'))
    return sendPrint(orgId, source, locale, query.format || 'pdf', set, status)
  }, { isSignIn: true, query: printQuery })
  // ── Certificates ──
  .get('/delivery-certificates', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return listCertificates(orgId, query)
  }, { isSignIn: true })
  .post('/delivery-certificates', async ({ params: { orgId }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return answer(status, async () => {
      const made = await createCertificate(orgId, user.id, body)
      audit(orgId, user.id, 'create', 'delivery_certificate', made.certificate)
      return made
    })
  }, {
    isSignIn: true,
    body: t.Object({
      invoiceId: t.String(),
      deliveryIds: t.Array(t.String(), { minItems: 1, maxItems: 500 }),
      date: t.Optional(t.String()),
    }),
  })
  .post('/delivery-certificates/:id/storno', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return answer(status, async () => {
      const done = await stornoCertificate(orgId, user.id, id, body.reason)
      audit(orgId, user.id, 'storno', 'delivery_certificate', done.certificate)
      return done
    })
  }, { isSignIn: true, body: reasonBody })
  // The CERT over the union of its deliveries' lines.
  .get('/delivery-certificates/:id/print', async ({ params: { orgId, id }, query, user, status, set }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const locale = query.locale || 'bg'
    const source = await certificatePrintSource(orgId, id, locale)
    if (!source) return status(404, NOT_FOUND('Certificate'))
    return sendPrint(orgId, source, locale, query.format || 'pdf', set, status)
  }, { isSignIn: true, query: printQuery })

/** `GET /invoices/:id/deliveries`: a document's deliveries, certificates, per-line remaining, status and R6's `required`. */
export const invoiceDeliveriesController = new Elysia({ prefix: '/org/:orgId/invoices' })
  .use(AppAuthService)
  .get('/:id/deliveries', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return (await deliveriesOfDocument(orgId, id)) ?? status(404, NOT_FOUND('Document'))
  }, { isSignIn: true })
