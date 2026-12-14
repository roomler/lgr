import { Elysia, t } from 'elysia'
import { PRICE_UPDATE_KEYS, PRICE_UPDATE_PERCENT } from 'config/price-update'
import { AppAuthService } from '../auth/app-auth.service.js'
import { PriceUpdateError, priceArticleEntry, priceRunEntry, updateProductPrices } from 'services/biz/bulk-pricing.service'
import { updateProductPricesOnce } from 'services/biz/price-update-run.service'
import { IdempotencyError, readIdempotencyKey } from 'services/biz/hot-path-key'
import { createAuditEntry, generateCorrelationId, recordAuditEntries } from 'services/biz/audit-log.service'
import { allowLongRequest } from '../../lib/long-request.js'

/**
 * #1224 — Update Prices, the Products page's dialog (`services/biz/bulk-pricing.service.ts`). Under the route rule of
 * Bulk Pricing, whose page it replaces (`writes('bulk-pricing')`); the service refuses a price the role does not see.
 *
 * #1231: a run the dialog confirms carries its `Idempotency-Key` and is applied once, whatever repeats the request
 * (`services/biz/price-update-run.service.ts`). A request without one runs as it always did.
 */
export const bulkPricingController = new Elysia({ prefix: '/org/:orgId/warehouse/bulk-pricing' })
  .use(AppAuthService)
  .post(
    '/update',
    async ({ params: { orgId }, body, headers, request, server, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      // A whole catalogue took 13 s on the dev PC (25,000 articles, three prices): a larger one, or a slower disk, may
      // pass Elysia's 30 s, and a cut run reads as failed after its prices changed.
      allowLongRequest(server, request)

      // A dry run writes nothing, so it is never keyed.
      let key: string | undefined
      try {
        key = body.dryRun ? undefined : readIdempotencyKey(headers)
        if (key) return await updateProductPricesOnce(orgId, user, body, key)
      } catch (e) {
        if (e instanceof PriceUpdateError) return status(e.statusCode, { message: e.message, ...e.details })
        if (e instanceof IdempotencyError) return status(e.statusCode, { code: e.code, message: e.message })
        throw e
      }

      let result
      try {
        result = await updateProductPrices(orgId, user, body)
      } catch (e) {
        if (e instanceof PriceUpdateError) return status(e.statusCode, { message: e.message, ...e.details })
        throw e
      }
      const { productChanges, ...answer } = result
      if (result.dryRun || !productChanges.length) return answer

      // As Bulk Pricing wrote it: one entry for the run, and one per changed article with each price before and after.
      const correlationId = generateCorrelationId()
      createAuditEntry(priceRunEntry(orgId, user.id, correlationId, body, result))
      // Not awaited, as `createAuditEntry` is not: Elysia cuts a request at 30 s (`idleTimeout`), and on a whole
      // catalogue (25,000 articles, 2026-12-14 on the dev PC) the prices took 13 s and their entries 10 s more. A keyed
      // run writes them in each batch's transaction instead. Never throws.
      void recordAuditEntries(productChanges.map((pc) => priceArticleEntry(orgId, user.id, correlationId, pc)))
      return answer
    },
    {
      isSignIn: true,
      body: t.Object({
        productIds: t.Optional(t.Array(t.String({ maxLength: 64 }), { maxItems: 50_000 })),
        // The list's query keys, as `GET /warehouse/product` takes them (a tag list may be a list), as the export's.
        filter: t.Optional(t.Record(t.String(), t.Union([t.String(), t.Number(), t.Boolean(), t.Array(t.String())]))),
        prices: t.Array(
          t.Object({
            key: t.Union(PRICE_UPDATE_KEYS.map((k) => t.Literal(k))),
            percent: t.Number({ exclusiveMinimum: PRICE_UPDATE_PERCENT.above, maximum: PRICE_UPDATE_PERCENT.max }),
          }),
          { minItems: 1, maxItems: PRICE_UPDATE_KEYS.length },
        ),
        dryRun: t.Optional(t.Boolean()),
      }),
    },
  )
