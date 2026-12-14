import { Elysia, t } from 'elysia'
import { PRICE_UPDATE_KEYS, PRICE_UPDATE_PERCENT } from 'config/price-update'
import { AppAuthService } from '../auth/app-auth.service.js'
import { PriceUpdateError, updateProductPrices } from 'services/biz/bulk-pricing.service'
import { createAuditEntry, generateCorrelationId, recordAuditEntries } from 'services/biz/audit-log.service'
import { allowLongRequest } from '../../lib/long-request.js'

/**
 * #1224 — Update Prices, the Products page's dialog (`services/biz/bulk-pricing.service.ts`). Under the route rule of
 * Bulk Pricing, whose page it replaces (`writes('bulk-pricing')`); the service refuses a price the role does not see.
 */
export const bulkPricingController = new Elysia({ prefix: '/org/:orgId/warehouse/bulk-pricing' })
  .use(AppAuthService)
  .post(
    '/update',
    async ({ params: { orgId }, body, request, server, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      // A whole catalogue took 13 s on the dev PC (25,000 articles, three prices): a larger one, or a slower disk, may
      // pass Elysia's 30 s, and a cut run reads as failed after its prices changed.
      allowLongRequest(server, request)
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
      createAuditEntry({
        orgId, userId: user.id, action: 'bulk_price_adjust', module: 'warehouse',
        entityType: 'product', entityId: orgId, entityName: 'Update Prices',
        correlationId,
        changes: [{
          field: 'bulkAdjust',
          oldValue: null,
          newValue: {
            prices: body.prices,
            ...(body.productIds?.length ? { productIds: body.productIds } : {}),
            ...(body.filter ? { filter: body.filter } : {}),
            productsUpdated: result.productsUpdated,
            pricesAdjusted: result.pricesAdjusted,
          },
        }],
      })
      // Not awaited, as `createAuditEntry` is not: Elysia cuts a request at 30 s (`idleTimeout`), and on a whole
      // catalogue (25,000 articles, 2026-12-14 on the dev PC) the prices took 13 s and their entries 10 s more. A cut
      // request reads as failed after its prices changed, and a second run would raise them twice. Never throws.
      void recordAuditEntries(productChanges.map((pc) => ({
        orgId, userId: user.id, action: 'update', module: 'warehouse',
        entityType: 'product', entityId: pc.productId, entityName: pc.productName,
        correlationId,
        changes: pc.changes,
      })))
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
