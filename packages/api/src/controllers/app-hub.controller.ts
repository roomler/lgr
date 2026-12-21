import { Elysia, t } from 'elysia'
import { can, grantOf } from 'services/biz/access/evaluate'
import { AuthService } from '../auth/auth.service.js'
import { getAvailableApps, activateApp, deactivateApp, UnknownAppError } from 'services/biz/app-hub.service'
import type { AppId } from 'config/constants'

export const appHubController = new Elysia({ prefix: '/org/:orgId/apps' })
  .use(AuthService)
  .get('/', async ({ params: { orgId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    // FR-27.5, P3-5 (#529): the tiles of the role's apps, from its live grant; never the token's legacy claims.
    const apps = await getAvailableApps(orgId, grantOf(user), user.id)
    return { apps }
  }, { isSignIn: true })
  .post(
    '/:appId/activate',
    async ({ params: { orgId, appId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'apps.manage')) return status(403, { message: 'Admin only' })

      try {
        const app = await activateApp(orgId, appId as AppId, user.id)
        return { app }
      } catch (err: any) {
        // #1477: an app the catalogue does not have names nothing here, and nothing was written.
        if (err instanceof UnknownAppError) return status(404, { code: err.code, message: err.message, param: err.param })
        // Anything else is rethrown: the error handler passes only our own words, never a database error's text.
        throw err
      }
    },
    { isSignIn: true },
  )
  .post(
    '/:appId/deactivate',
    async ({ params: { orgId, appId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'apps.manage')) return status(403, { message: 'Admin only' })

      try {
        const app = await deactivateApp(orgId, appId as AppId)
        return { app }
      } catch (err: any) {
        // #1477: an app the catalogue does not have names nothing here, and nothing was written.
        if (err instanceof UnknownAppError) return status(404, { code: err.code, message: err.message, param: err.param })
        // Anything else is rethrown: the error handler passes only our own words, never a database error's text.
        throw err
      }
    },
    { isSignIn: true },
  )
