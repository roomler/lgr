import { Elysia, t } from 'elysia'
import { nodeRole } from 'config'
import { Org } from 'db/models'
import { accessAnswerFor } from 'services/biz/access/live'
import { orgWarehouseOf, roleDisplayOfMember } from 'services/biz/identity/session.service'
import {
  LocalCredentialError, hasPin, pinCloudOf, pinSignIn, removePin, setPin, PIN_MAX, PIN_MIN,
} from 'services/biz/identity/local-credentials.service'
import { pinScope } from 'services/biz/identity/refresh-scope'
import { AuthService } from '../auth/auth.service.js'
import { auditSignIn, grantRefreshToken } from '../auth/session-answer.js'
import { setSessionCookie } from '../auth/session-cookie.js'
import { PIN_SESSION_TTL_SECONDS, pinSession, tillOf } from '../auth/till.js'

/**
 * Signing in at a till with a PIN (FR-20.40, plan step P1-5), on a master only: every route here but
 * the `/methods` probe answers 404 on global, where there is no `local_credentials` and nothing a PIN
 * could unlock.
 *
 * - The till is a desktop paired with this master, on the LAN ingress (`tillOf`). Its token names its
 *   org, so a PIN signs in to that org and no other. ⚠ Never through the tunnel (P3).
 * - A PIN session lasts a shift (`PIN_SESSION_TTL_SECONDS`) and reaches the till only
 *   (`amr: ['pin']`, `pinScopeRefusal`).
 * - It begins a PIN family of refresh tokens (2026-12, `refresh-scope.ts`): the till keeps the session
 *   going, a PIN session at a time, at this till only, while the PIN it proved is the person's.
 * - The PIN itself is set by its person, signed in with the password (`PUT /pin`). B39: on a linked server it goes up
 *   to lgrai.app, sealed, at the next round, and `cloud` says whether lgrai.app holds it (`pinCloudOf`). A local
 *   PASSWORD is never set here: on a linked server it is lgrai.app's, and only its feed writes one.
 */
const NOT_FOUND = { code: 'not_found', message: 'Not found.' }

export const localAuthController = new Elysia({ prefix: '/auth/local' })
  .use(AuthService)
  /** Whether this client may offer the PIN pad. Every till page asks, so off a master it says no: a 404 is a red line in every browser's console. */
  .get('/methods', async ({ headers }) => {
    if (nodeRole() !== 'master') return { pin: false }
    return { pin: !!(await tillOf(headers)), pinLength: { min: PIN_MIN, max: PIN_MAX } }
  })
  .post('/pin', async ({ body, headers, cookie, jwt, set, status }) => {
    const till = await tillOf(headers)
    if (!till) return status(404, NOT_FOUND)

    let orgId: string | undefined = till.source === 'lan' ? till.orgId : undefined
    if (till.source === 'console') {
      const org = body.orgSlug ? await Org.findOne({ slug: body.orgSlug }, { _id: 1 }).lean().exec() : null
      orgId = org ? String((org as any)._id) : undefined
    }
    if (!orgId) return status(422, { code: 'org_required', message: 'Name the organization (orgSlug) on the console.' })

    try {
      const { user, identity, pinSetAt } = await pinSignIn({
        orgId, operatorCode: body.operatorCode, pin: body.pin, desktopId: till.source === 'lan' ? till.desktopId : undefined,
      })
      const org = await Org.findById(orgId).exec()
      if (!org) return status(404, NOT_FOUND)
      const session = await pinSession(user, identity)
      const exp = Math.floor(Date.now() / 1000) + PIN_SESSION_TTL_SECONDS
      const token: string = await (jwt as any).sign({ ...session, exp })
      setSessionCookie(cookie as any, token, PIN_SESSION_TTL_SECONDS)
      await grantRefreshToken(cookie, session, headers, pinScope(till, orgId, pinSetAt))
      await auditSignIn(session, 'pin')
      // Owner, 2026-12-13: the top bar names the org by its own warehouse, on a till too.
      const warehouse = await orgWarehouseOf(org._id)
      return {
        user: session,
        token,
        org: { id: String(org._id), name: org.name, slug: org.slug, ...(warehouse ? { warehouse } : {}) },
        orgs: [{ orgId: String(org._id), name: org.name, slug: org.slug, ...(warehouse ? { warehouse } : {}), role: await roleDisplayOfMember(user._id), current: true }],
        needsOrgChoice: false,
        // FR-27 P3-5 (#529): the token carries no grant.
        access: await accessAnswerFor(session),
      }
    } catch (e) {
      if (!(e instanceof LocalCredentialError)) throw e
      if (e.retryAfterSeconds) set.headers['retry-after'] = String(e.retryAfterSeconds)
      return status(e.statusCode as any, { code: e.code, message: e.message, ...(e.retryAfterSeconds ? { retryAfterSeconds: e.retryAfterSeconds } : {}) })
    }
  }, {
    body: t.Object({
      operatorCode: t.String({ maxLength: 8 }),
      pin: t.String({ maxLength: PIN_MAX }),
      orgSlug: t.Optional(t.String()),
    }),
  })
  /** Whether the signed-in person has a PIN that works here. */
  .get('/pin', async ({ user, status }) => {
    if (nodeRole() !== 'master') return status(404, NOT_FOUND)
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!user.iid) return { set: false }
    const set = await hasPin(user.iid)
    // B39: whether lgrai.app holds it too, so that a replacement server receives it. Mend 2 (ruling 3): with none here,
    // whether lgrai.app answered that the person removed it there, after it was set here.
    const cloud = await pinCloudOf(user.iid)
    return { set, ...(set || cloud === 'removed_on_lgrai' ? { cloud } : {}) }
  }, { isSignIn: true })
  /** Set or change the signed-in person's PIN. The password proves it, and a PIN session may not. */
  .put('/pin', async ({ user, body, status }) => {
    if (nodeRole() !== 'master') return status(404, NOT_FOUND)
    if (!user) return status(401, { message: 'Unauthorized' })
    if (user.amr?.includes('pin')) return status(403, { code: 'password_required', message: 'Sign in with your password to set a PIN.' })
    if (!user.iid) return status(409, { code: 'not_a_person', message: 'Sign in again before setting a PIN.' })
    try {
      await setPin(user.iid, body.password, body.pin)
      return { set: true, cloud: await pinCloudOf(user.iid) }
    } catch (e) {
      if (!(e instanceof LocalCredentialError)) throw e
      return status(e.statusCode as any, { code: e.code, message: e.message })
    }
  }, {
    isSignIn: true,
    body: t.Object({ password: t.String(), pin: t.String({ maxLength: PIN_MAX }) }),
  })
  .delete('/pin', async ({ user, status }) => {
    if (nodeRole() !== 'master') return status(404, NOT_FOUND)
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!user.iid) return status(409, { code: 'not_a_person', message: 'Sign in again before removing a PIN.' })
    await removePin(user.iid)
    return { set: false }
  }, { isSignIn: true })
