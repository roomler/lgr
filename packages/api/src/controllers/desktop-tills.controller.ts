import { Elysia } from 'elysia'
import { can } from 'services/biz/access/evaluate'
import { AuthService } from '../auth/auth.service.js'
import { tillSellsInOrg } from '../lib/till-receipts.js'

/**
 * #1286: what the Desktops page shows of each till beside its row: whether it sells, why, and whether its page waits
 * for a reload (a page that has said no word since its window opened, from before this block, or one whose word
 * names another build than the one served). `GET /org/:orgId/desktops/till-states`, under the `desktops` rule.
 *
 * The build served is the one every answer of this hub names (`x-lgr-build`, set before any handler runs).
 */
export const desktopTillsController = new Elysia({ prefix: '/org/:orgId/desktops' })
  .use(AuthService)
  .get(
    '/till-states',
    async ({ params: { orgId }, user, status, set }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      const served = set.headers?.['x-lgr-build']
      return { tills: await tillSellsInOrg(orgId, { servedBuild: typeof served === 'string' && served ? served : null }) }
    },
    { isSignIn: true },
  )
