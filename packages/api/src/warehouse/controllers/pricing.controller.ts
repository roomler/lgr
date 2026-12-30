import { Elysia, t } from 'elysia'
import { PRICED_LINES_PER_REQUEST } from 'config/stock-lines'
import { AppAuthService } from '../auth/app-auth.service.js'
import { resolvePrice, listPriceOptions, listPriceOptionsForLines, resolvePriceForLines, type PricedLine } from 'services/biz/pricing.service'
import { lastPricesForContact } from 'services/biz/last-price.service'
import { grantOf } from 'services/biz/access/evaluate'
import { redactPriceOptions, redactResolution } from 'config/access'

/** #1833: `lines`, `<article>:<quantity>` by commas (the quantity left out: none), in the order the answers come. */
const ID = '[0-9a-fA-F]{24}'
const LINE = `${ID}(:[0-9]{1,15}([.][0-9]{1,9})?)?`
const forLines = t.Object({
  lines: t.String({ pattern: `^${LINE}(,${LINE}){0,${PRICED_LINES_PER_REQUEST - 1}}$` }),
  contactId: t.Optional(t.String({ pattern: `^${ID}$` })),
  all: t.Optional(t.String()),
})
const linesOf = (text: string): PricedLine[] => text.split(',').map((line) => {
  const [productId, quantity] = line.split(':')
  return { productId: productId.toLowerCase(), quantity: quantity ? Number(quantity) : undefined }
})

export const pricingController = new Elysia({ prefix: '/org/:orgId/pricing' })
  .use(AppAuthService)
  .get(
    '/resolve',
    async ({ params: { orgId }, query, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })

      if (!query.productId) {
        return status(400, { message: 'productId is required' })
      }

      const result = await resolvePrice(
        orgId,
        query.productId as string,
        (query.contactId as string) || undefined,
        query.quantity ? Number(query.quantity) : undefined,
      )

      // FR-27.11.C.6: the final price stays; a step of a level the role does not see goes, or is the "Customer price".
      return redactResolution(grantOf(user as any), result as any)
    },
    { isSignIn: true },
  )
  .get(
    '/options',
    async ({ params: { orgId }, query, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })

      const productId = query.productId as string
      if (!productId) return status(400, { message: 'productId is required' })

      const result = await listPriceOptions(
        orgId,
        productId,
        (query.contactId as string) || undefined,
        query.quantity ? Number(query.quantity) : undefined,
        undefined,
        { all: query.all === 'true' || query.all === '1' },
      )
      // FR-27.6 / FR-27.11.C.6: no option of a level the role does not see (the buying-price slot is a cost figure);
      // the customer's own price, if hidden, as "Customer price".
      return redactPriceOptions(grantOf(user as any), result as any)
    },
    { isSignIn: true },
  )
  // #1833: the two above for a document's lines at once. An article ticked in the picker cost two requests, 100 of them 200.
  // A read, so a GET: the access rule of `pricing` is one. Each answer goes through the same redaction as alone.
  .get('/resolve/for-lines', async ({ params: { orgId }, query: { lines, contactId }, user }) => {
    const grant = grantOf(user)
    const found = await resolvePriceForLines(orgId, linesOf(lines), contactId)
    return { lines: found.map(r => r && redactResolution(grant, r)) }
  }, { isSignIn: true, query: forLines })
  .get('/options/for-lines', async ({ params: { orgId }, query: { lines, contactId, all }, user }) => {
    const grant = grantOf(user)
    const found = await listPriceOptionsForLines(orgId, linesOf(lines), contactId, { all: all === 'true' })
    return { lines: found.map(r => r && redactPriceOptions(grant, r)) }
  }, { isSignIn: true, query: forLines })
  /**
   * #145 — the price each product was last sold at to this customer (`last-price.service.ts`).
   * `{ prices: { [productId]: { price, invoiceNumber, issueDate, … } } }`; a product never sold
   * to them is simply absent.
   */
  .get(
    '/last-prices',
    async ({ params: { orgId }, query, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const contactId = query.contactId as string
      if (!contactId) return status(400, { message: 'contactId is required' })
      const productIds = String(query.productIds || '').split(',').map(s => s.trim()).filter(Boolean)
      const prices = await lastPricesForContact(orgId, contactId, productIds, {
        currency: (query.currency as string) || undefined,
        excludeInvoiceId: (query.excludeId as string) || undefined,
      })
      return { prices }
    },
    { isSignIn: true },
  )
