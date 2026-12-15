import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { bringForeignReceipt } from 'services/biz/cash-register/foreign-receipt'
import { RegisterRefusal } from 'services/biz/cash-register/register.service'

/**
 * #1248 — the receipt another system printed for an imported invoice, brought off the customer's slip, so that a credit
 * note's refund at the counter can storno it (`services/biz/cash-register/foreign-receipt.ts`). The same route corrects
 * it until a storno cites it.
 *
 * Its rule in `config/access/routes.ts` is the storno's, `cash-sales.storno`: what it brings is what a storno prints.
 * It reaches no device. The refund itself goes through `/send` or `/payments` on the credit note, as every refund does.
 */
export const foreignReceiptController = new Elysia({ prefix: '/org/:orgId/invoices' })
  .use(AppAuthService)
  .post(
    '/:id/foreign-receipt',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      try {
        return { foreignReceipt: await bringForeignReceipt(orgId, user, id, body) }
      } catch (e) {
        if (e instanceof RegisterRefusal) return status(e.statusCode, e.body)
        throw e
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        /** As the receipt prints it: ED338085-1111-0082884. */
        unp: t.String({ maxLength: 40 }),
        /** The digits on the slip. */
        receiptNumber: t.String({ maxLength: 20 }),
        /** The date and time on the slip, as the device's clock showed them: `YYYY-MM-DDTHH:mm`, seconds optional. */
        printedAt: t.String({ maxLength: 40 }),
      }),
    },
  )
