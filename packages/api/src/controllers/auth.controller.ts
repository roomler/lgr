import { isDuplicate } from 'services/biz/duplicate-words'
import { isInternalError } from '../lib/server-error.js'
import { Elysia, t } from 'elysia'
import { AuthService } from '../auth/auth.service.js'
import {
  register,
  registerForServerInvite,
  activatePerson,
  activateMembership,
  login,
  sessionFor,
  tokenize,
  resendActivation,
  LoginRefusedError,
  INVALID_CREDENTIALS,
  type SessionUser,
} from 'services/biz/auth.service'
import { chooseLanding, identityClaims, keptOnServer, membershipsOf, orgWarehouseOf, roleDisplayOfMember, type Membership } from 'services/biz/identity/session.service'
import { RoleCheckUnavailableError, accessAnswerFor, accessAnswerOf } from 'services/biz/access/live'
import {
  BEARER_REQUIRED,
  NOT_A_PERSON,
  auditSignIn,
  bearerPresent,
  callerOf,
  enterJoined,
  enterOrg,
  grantRefreshToken,
  orgBrief,
  orgList,
  personSummary,
  warehouseFor,
} from '../auth/session-answer.js'
import { revokeRefreshFamilyOf } from 'services/biz/identity/refresh-token.service'
import { desktopScope } from 'services/biz/identity/refresh-scope'
import { logger } from 'services/logger'
import { bearerPersonOf } from '../auth/refresh-bearer.js'
import {
  changeOwnName,
  changePassword,
  createOrgForPerson,
  mailOwnInvitation,
  ownInvitation,
  requestPasswordReset,
  resetPassword,
} from 'services/biz/identity/account.service'
import {
  loginRetryAfterSeconds,
  recordLoginFailure,
  clearLoginFailures,
  passwordResetRetryAfterSeconds,
  recordPasswordResetRequest,
  activationRetryAfterSeconds,
  recordActivationFailure,
  activationResendRetryAfterSeconds,
  recordActivationResend,
  inviteMailRetryAfterSeconds,
  recordInviteMail,
} from 'services/biz/login-throttle.service'
import { isWithheldInviteCode } from 'services/dao/invite.dao'
import { confirmAddressChange, requestAddressChange } from 'services/biz/identity/address-change.service'
import { clientIp } from '../auth/client-ip.js'
import { frontSource } from '../front/front-guard.js'
import { isLinkedMaster, linkedServer } from 'services/biz/node/link'
import { IdentityError } from 'services/biz/identity/identity.service'
import {
  redeemLoginHandoff,
  redeemDesktopHandoff,
  HandoffError,
  HANDOFF_REFUSED,
} from 'services/biz/oauth.service'
import { OAUTH_HANDOFF, readFlowCookie, clearFlowCookie } from '../auth/oauth-cookies.js'
import {
  setSessionCookie,
  clearSessionCookie,
  clearRefreshCookie,
  refreshCookieValue,
  SESSION_TTL_SECONDS,
} from '../auth/session-cookie.js'
import { orgDao } from 'services/dao/org.dao'
import { userDao } from 'services/dao/user.dao'
import { Identity, Invite, Org, Role, User, settingsForClient, type IIdentity, type IUser } from 'db/models'
import { roleDisplay } from 'config/access'
import { sendEmail } from 'services/biz/email.service'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { config, nodeRole } from 'config'

const ACTIVATED = 'Account activated successfully. You can now sign in.'
const ACTIVATION_INVALID = 'Invalid or expired activation token'

/**
 * #1411: the browser that opened an activation link and chose the password is signed in, as a sign-in with that
 * password would be: into the membership the link activated when it has a role and is not kept on its server, else
 * where the person lands (`chooseLanding`), else as the person alone, to choose (`needsOrgChoice`). The person is read
 * after the activation, so the session carries the `tokenVersion` it moved to.
 */
async function sessionAfterActivation(
  ctx: { jwt: { sign(payload: Record<string, unknown>): Promise<string> }; cookie: Record<string, any>; headers: Record<string, string | undefined> },
  identity: IIdentity,
  member?: IUser,
) {
  // The activation is done whatever happens here: a session that cannot be given leaves the person to sign in.
  return signInAfterActivation(ctx, identity, member).catch(err => {
    logger.warn({ err, identityId: identity._id }, 'Activated, but no session could be given: the person signs in')
    return {}
  })
}

async function signInAfterActivation(
  ctx: { jwt: { sign(payload: Record<string, unknown>): Promise<string> }; cookie: Record<string, any>; headers: Record<string, string | undefined> },
  identity: IIdentity,
  member?: IUser,
) {
  const memberships = await membershipsOf(identity._id)
  const landable = (m?: IUser | null) => !!m?.roleId && m.isActive !== false
  const chosen = member && landable(member) && !(await keptOnServer(member)) ? member : chooseLanding(identity, memberships)?.user
  if (chosen && landable(chosen)) return enterOrg(ctx, chosen, identity, undefined, 'password')
  const person = identityClaims(identity)
  const token: string = await ctx.jwt.sign({ ...person, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS })
  await grantRefreshToken(ctx.cookie, person, ctx.headers)
  return { token, needsOrgChoice: true, orgs: orgList(memberships), identity: personSummary(identity) }
}

/**
 * Open invitations pinned to this address, with their org: what the person may join. #1411 (mend 3): to a person whose
 * address nothing proved, each is marked `confirmAddress` ("Confirm your address to accept"): accepting it mails a code
 * to the address, and only that code with the password they choose accepts it (`account.service.ts#confirmsAddressFirst`).
 * #1411 (mend 4): such an invitation is listed WITHOUT its code: the account's holder may not be the mailbox's reader,
 * and the code is the invitation's credential, which goes only by mail to its address. It names its `inviteId`, by which
 * the person asks for the invitation to be mailed again (`POST /auth/invitations/:inviteId/mail`). A bundle's stand-in
 * (`withheld-…`, a restore before mend 4) is no invitation, and is not listed.
 */
async function invitationsFor(identity: Pick<IIdentity, 'email' | 'emailVerified'>) {
  // B29: on a linked server an invitation is accepted on the cloud, and a row of this server admits nobody.
  if (isLinkedMaster()) return []
  const confirmAddress = identity.emailVerified !== true
  const invites = await Invite.find({
    targetEmail: identity.email,
    status: 'active',
    // FR-20 B40 (mend 4): a member's invitation is never listed with its code: whoever opens it takes the membership
    // its server holds, so it is opened only from the mail to the member's address.
    existingMember: { $ne: true },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  })
    .collation({ locale: 'en', strength: 2 })
    .lean()
    .exec()
  const orgs = await Org.find({ _id: { $in: invites.map(i => i.orgId) } }, { name: 1, slug: 1 }).lean().exec()
  const byId = new Map(orgs.map(o => [String(o._id), o]))
  // FR-27 P3-5: the role an invitation gives, for display. One that names none shows none (FR-27 P3-9: no legacy key).
  const roleIds = invites.map(i => i.assignRoleId).filter(Boolean)
  const roles = roleIds.length ? await Role.find({ _id: { $in: roleIds } }, { name: 1, isBuiltin: 1, templateKey: 1 }).lean().exec() : []
  const roleOf = new Map(roles.map(r => [String(r._id), roleDisplay(r)]))
  return invites
    .filter(i => byId.has(String(i.orgId)) && !isWithheldInviteCode(i.code))
    // #1411 (mend 5, N3): to a holder whose address nothing proved, only THAT an invitation waits: its `inviteId`, by
    // which they ask for it to be mailed, and nothing that names its org or its role. The account's holder may not be
    // the mailbox's reader, and an invitation tells who works where, as what; the mail to the address names both.
    .map(i => confirmAddress
      ? { inviteId: String(i._id), confirmAddress: true as const, expiresAt: i.expiresAt }
      : {
        code: i.code,
        orgId: String(i.orgId),
        name: byId.get(String(i.orgId))!.name,
        slug: byId.get(String(i.orgId))!.slug,
        role: (i.assignRoleId && roleOf.get(String(i.assignRoleId))) || '',
        expiresAt: i.expiresAt,
      })
}

export const authController = new Elysia({ prefix: '/auth' })
  .use(AuthService)
  .post(
    '/register',
    async ({ body, set, headers }) => {
      try {
        // FR-20.17 (#350): on a master, registering reaches this handler only through the setup
        // console (`front-guard.ts`), behind the one-time setup token on the server itself. The
        // org founded there gets its first admin active: an Air-gapped master has no mail to prove
        // an address with, and the token proved more than a link would.
        const fromSetup = nodeRole() === 'master' && frontSource(headers) === 'console'
        // ⚠ S-06: the activation code is NOT in this response. It used to be, which let whoever
        // registered activate without the email — so the email proved nothing. It reaches the
        // person only by mail; an expired link of either kind (a membership's, or a person's for
        // one who registered through a server's invitation) is replaced through `/activate/resend`.
        // B29 (journey row 4): a server's invitation of an org that lives there makes the person only.
        const person = await registerForServerInvite(body)
        if (person) {
          return {
            message: 'Registration successful. Please check your email to activate your account.',
            active: false,
            joinsOn: 'server' as const,
            org: { id: String(person.org._id), name: person.org.name, slug: person.org.slug },
          }
        }
        const { org, user, active } = await register(body, { activeFromSetup: fromSetup })

        return {
          message: active ? 'Registered. Sign in now.' : 'Registration successful. Please check your email to activate your account.',
          active,
          org: { id: String(org._id), name: org.name, slug: org.slug },
          userId: String(user._id),
        }
      } catch (err: any) {
        if (err instanceof IdentityError) {
          // `account_exists`: this address already has an account. The UI sends them to sign in.
          set.status = err.status
          return { message: err.message, code: err.code }
        }
        // #1628: the invitation's role could not be read, before anything was written: try again.
        if (err instanceof RoleCheckUnavailableError) throw err
        // #1832: the machinery's words (the database's, a schema's) are never said to a stranger: the app's own handler.
        if (isInternalError(err) || isDuplicate(err)) throw err
        set.status = 400
        return { message: err.message }
      }
    },
    {
      // The registration page hides the organisation's two fields from an invited person and still posts
      // them, empty. An empty one is an absent one: only someone founding an organisation names it, and
      // `register` says so when it is missing. An invited person cannot fill a field the page does not show.
      transform({ body }) {
        const sent: unknown = body
        if (!sent || typeof sent !== 'object') return
        const fields = sent as Record<string, unknown>
        for (const field of ['orgName', 'orgSlug']) if (fields[field] === '') delete fields[field]
      },
      body: t.Object({
        orgName: t.Optional(t.String({ minLength: 2 })),
        orgSlug: t.Optional(t.String({ minLength: 2 })),
        email: t.String({ format: 'email' }),
        username: t.String({ minLength: 3 }),
        // S-09: the rule a password change and a reset already apply (12; was 6 here).
        password: t.String({ minLength: 12, maxLength: 256 }),
        firstName: t.String({ minLength: 1 }),
        middleName: t.Optional(t.String()),
        lastName: t.String({ minLength: 1 }),
        baseCurrency: t.Optional(t.String()),
        locale: t.Optional(t.String()),
        inviteCode: t.Optional(t.String()),
      }),
    },
  )
  .post(
    '/login',
    async ({ jwt, body, cookie, set, headers }) => {
      // S-08 — refuse a locked-out guesser BEFORE any argon2 work, and count only failures.
      const attempt = { orgSlug: body.orgSlug, username: body.username, ip: clientIp(headers) }
      // A throttle that cannot be read fails OPEN: an outage of this table must not lock everyone out.
      const retryAfter = await loginRetryAfterSeconds(attempt).catch(e => {
        console.warn('Login throttle read failed:', e)
        return 0
      })
      if (retryAfter > 0) {
        set.status = 429
        set.headers['retry-after'] = String(retryAfter)
        return {
          message: `Too many sign-in attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
          code: 'too_many_attempts',
          retryAfterSeconds: retryAfter,
        }
      }

      try {
        // FR-20.40: a local password signs in on the LAN and the console, never through the tunnel.
        const result = await login({ ...body, localAllowed: frontSource(headers) !== 'tunnel' })
        await clearLoginFailures(attempt).catch(e => console.warn('Login throttle clear failed:', e))
        const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS

        if (result.kind === 'choose') {
          // Signed in as a person, in no org yet (rule 5: nothing to land in that they chose). The
          // token names the person and reaches the identity routes only. No cookie: it is not a
          // session, and must never replace the cookie another tab's session uses. It names a person, so
          // the browser gets a refresh token: an identity-only session runs out too.
          const person = identityClaims(result.identity)
          const token: string = await jwt.sign({ ...person, exp })
          await grantRefreshToken(cookie, person, headers)
          return {
            token,
            needsOrgChoice: true,
            orgs: orgList(result.memberships),
            identity: personSummary(result.identity),
          }
        }

        const { user, org } = result
        const token: string = await jwt.sign({ ...user, exp })
        setSessionCookie(cookie, token)
        // Both paths, the person's and the legacy org one: a linked membership's session names its person.
        await grantRefreshToken(cookie, user, headers)
        await auditSignIn(user, 'password')

        return {
          user,
          token,
          org: orgBrief(org, await warehouseFor(result.memberships, user.orgId)),
          orgs: orgList(result.memberships, user.orgId),
          needsOrgChoice: false,
          // FR-27 P3-5 (#529): the token carries no grant; the SPA decides on this until `/auth/me`.
          access: await accessAnswerFor(user),
        }
      } catch (err: any) {
        // #1628: the password was right and nothing is issued yet: try again, never "wrong password".
        if (err instanceof RoleCheckUnavailableError) throw err
        set.status = 401
        if (err instanceof LoginRefusedError) {
          // Several people use this username: ask for the email or the org. Nothing was checked
          // against anyone's password, so it is not a failure to count.
          if (err.code === 'ambiguous_login') set.status = 409
          if (err.code === 'no_role') set.status = 403
          // B29: the copy of a membership its server keeps, answered as the switch answers it.
          if (err.code === 'kept_on_server') set.status = 409
          // Only a wrong password counts. `not_activated` / `disabled` are said to someone who just
          // proved the password, and charging those to the throttle would lock out a real owner.
          if (err.code === 'invalid_credentials') {
            await recordLoginFailure(attempt).catch(e => console.warn('Login throttle write failed:', e))
          }
          return { message: err.message, code: err.code }
        }
        // Anything else is ours, not the caller's: say no more than a wrong password would.
        console.warn('Login failed unexpectedly:', err)
        return { message: INVALID_CREDENTIALS, code: 'invalid_credentials' }
      }
    },
    {
      body: t.Object({
        // A username or an email address.
        username: t.String(),
        password: t.String(),
        // The legacy org path (scripts, the pre-identity UI). Without it, the person is signed in
        // and lands in an org they chose before, or chooses (`needsOrgChoice`).
        orgSlug: t.Optional(t.String()),
        // The org this browser was last in; honoured only if it is one of the person's.
        preferredOrgId: t.Optional(t.String()),
      }),
    },
  )
  /**
   * The signed-in person's orgs, and the invitations waiting for their address. Reachable with an
   * org session or with the identity-only token a sign-in gives someone who has not chosen yet.
   */
  .get('/orgs', async ({ user, person, status }) => {
    const iid = user?.iid ?? person?.iid
    if (!iid) {
      if (!user) return status(401, { message: 'Unauthorized' })
      // A session that names no person: a membership the migration has not linked, or a token
      // issued before it was. Its org is all it has; it carries no `tv` to be revoked by, so it
      // must not mint sessions in other orgs. The next sign-in names the person.
      const org = await orgDao.findById(user.orgId)
      const warehouse = org ? await orgWarehouseOf(user.orgId) : undefined
      return {
        orgs: org ? [{ orgId: user.orgId, name: org.name, slug: org.slug, ...(org.settings?.environment ? { environment: org.settings.environment } : {}), ...(warehouse ? { warehouse } : {}), role: await roleDisplayOfMember(user.id), current: true }] : [],
        invitations: [],
      }
    }
    const identity = await Identity.findById(iid, { email: 1, emailVerified: 1, passwordSetBy: 1 }).lean().exec()
    return {
      orgs: orgList(await membershipsOf(iid), user?.orgId),
      invitations: identity ? await invitationsFor(identity) : [],
    }
  })
  /**
   * #1411 (mend 4): mail an invitation pinned to the signed-in person's address to that address again: the org picker
   * lists one that asks the address confirmed first with nothing naming it (`invitationsFor`), and the person opens it
   * from the mail. The same answer whether or not anything was mailed (another's invitation, a spent one), so it tells
   * nothing of invitations that are not the person's. Mend 5 (N1): ownership is asked FIRST (`ownInvitation`); only
   * then is the limit read, per invitation and person and per IP, and only a mail that went out is counted, so a
   * stranger's posts never throttle the invitation's owner.
   */
  .post('/invitations/:inviteId/mail', async ({ params: { inviteId }, user, person, headers, status }) => {
    const iid = user?.iid ?? person?.iid
    if (!iid) return status(401, { message: 'Unauthorized' })
    const answer = { message: 'If this invitation is yours, it is on its way to your address.' }
    const own = await ownInvitation(iid, inviteId).catch(e => {
      console.warn('Invitation lookup failed:', e)
      return null
    })
    if (!own) return answer
    const ip = clientIp(headers)
    // A throttle that cannot be read fails OPEN, as the sign-in's does.
    const retryAfter = await inviteMailRetryAfterSeconds(inviteId, String(iid), ip).catch(e => {
      console.warn('Invitation mail throttle read failed:', e)
      return 0
    })
    if (retryAfter > 0) {
      return status(429, { message: 'Too many requests. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter })
    }
    const sent = await mailOwnInvitation(own).catch(e => {
      console.warn('Invitation mail failed:', e)
      return false
    })
    if (sent) await recordInviteMail(inviteId, String(iid), ip).catch(e => console.warn('Invitation mail throttle write failed:', e))
    return answer
}, { params: t.Object({ inviteId: t.String({ maxLength: 24 }) }) })
  /**
   * Enter one of the person's orgs. The answer is an ordinary org session for that membership:
   * the tenant guard and every permission check work on it exactly as on a sign-in's.
   *
   * ⚠ Bearer only (rule 7): the switch must be what this tab's token asked for, never what a stale
   * cookie named. ⚠ It never extends a session: the new token ends when the one it came from does,
   * and the browser keeps the refresh token it has (`POST /auth/refresh` extends it).
   */
  .post(
    '/switch',
    async ({ jwt, body, user, person, headers, cookie, status }) => {
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      const caller = callerOf(user, person)
      if (!caller?.iid) return status(403, NOT_A_PERSON)

      const member = await User.findOne({ identityId: caller.iid, orgId: body.orgId, isActive: true }).exec()
      const identity = member ? await Identity.findById(caller.iid, { tokenVersion: 1 }).exec() : null
      if (!member || !identity) {
        return status(403, { message: 'You are not a member of that organization.', code: 'not_a_member' })
      }
      // B29: the cloud's copy of a membership that the org's server keeps grants nothing here.
      if (await keptOnServer(member)) {
        return status(409, { message: 'This organization keeps your membership on its own server. Sign in there.', code: 'kept_on_server' })
      }
      return enterOrg({ jwt, cookie }, member, identity, caller.exp, 'switch')
    },
    { body: t.Object({ orgId: t.String({ minLength: 1 }) }) },
  )
  /**
   * Change the password, proving the current one (Phase 4). It becomes the person's own
   * (`passwordSetBy: self`, which is what rule 3 asks before joining or founding another org) and
   * every other session they hold ends. This tab gets a fresh token for where it is, ending when
   * the old one would have. Wrong current passwords count against the sign-in throttle: a stolen
   * session must not be a way to guess the password at leisure.
   */
  .post(
    '/password',
    async ({ jwt, body, user, person, headers, cookie, status }) => {
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      const caller = callerOf(user, person)
      if (!caller?.iid) return status(403, NOT_A_PERSON)

      const attempt = { orgSlug: '#password', username: caller.iid, ip: clientIp(headers) }
      const retryAfter = await loginRetryAfterSeconds(attempt).catch(() => 0)
      if (retryAfter > 0) {
        return status(429, { message: 'Too many attempts. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter })
      }
      accessAnswerOf(user) // #1628: every session ends with the change; this tab's next one names the role
      try {
        // Every refresh family of the person ended with the change (`setOwnPassword`); this browser gets a new one,
        // so the session that made the change stays signed in.
        const identity = await changePassword(caller.iid, body.currentPassword, body.newPassword)
        await clearLoginFailures(attempt).catch(() => undefined)
        const exp = caller.exp ?? Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
        if (user) {
          const member = await User.findById(user.id).exec()
          if (!member) return status(401, { message: 'Unauthorized' })
          const claims = await sessionFor(member, identity)
          const token: string = await jwt.sign({ ...claims, exp })
          setSessionCookie(cookie, token, Math.max(0, exp - Math.floor(Date.now() / 1000)))
          await grantRefreshToken(cookie, claims, headers)
          return { token, user: claims }
        }
        const personClaims = identityClaims(identity)
        await grantRefreshToken(cookie, personClaims, headers)
        return { token: await jwt.sign({ ...personClaims, exp }) }
      } catch (err) {
        if (err instanceof IdentityError) {
          if (err.code === 'wrong_password') await recordLoginFailure(attempt).catch(() => undefined)
          return status(err.status, { message: err.message, code: err.code })
        }
        throw err
      }
    },
    {
      body: t.Object({
        currentPassword: t.String({ maxLength: 256 }),
        // S-09: a new password has at least 12 characters.
        newPassword: t.String({ minLength: 12, maxLength: 256 }),
      }),
    },
  )
  /**
   * #1426: the person changes their own address, step 1: proving their password, they name the new address, and a code
   * goes to it (`address-change.service.ts#requestAddressChange`). The same answer for an address that is someone
   * else's: its mail says so. Wrong passwords count against the sign-in throttle under the password change's own key
   * (`#password`), so a stolen session guesses no faster here. ⚠ Bearer only (rule 7), like the password. ⚠ An org
   * session only (#1430 mend 2, N2): neither step is an identity route (`identity-routes.ts`), so the guard answers an
   * identity-only token 401, and the account page offers the change only in an org (`join-view.ts#accountParts`).
   */
  .post(
    '/email',
    async ({ body, user, headers, status }) => {
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      if (!user) return status(401, { message: 'Unauthorized' })
      const caller = callerOf(user, null)
      if (!caller?.iid) return status(403, NOT_A_PERSON)
      const attempt = { orgSlug: '#password', username: caller.iid, ip: clientIp(headers) }
      // A throttle that cannot be read fails OPEN, as the sign-in's does.
      const retryAfter = await loginRetryAfterSeconds(attempt).catch(e => {
        logger.warn({ err: e }, 'Address change throttle read failed')
        return 0
      })
      if (retryAfter > 0) {
        return status(429, { message: 'Too many attempts. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter })
      }
      try {
        const mailed = await requestAddressChange(caller.iid, body.email, body.currentPassword, { tv: caller.tv, ip: attempt.ip })
        await clearLoginFailures(attempt).catch(e => logger.warn({ err: e }, 'Sign-in throttle clear failed'))
        return { ...mailed, message: 'We sent a code to the new address.' }
      } catch (err) {
        if (err instanceof IdentityError) {
          if (err.code === 'wrong_password') await recordLoginFailure(attempt).catch(e => logger.warn({ err: e }, 'Sign-in throttle write failed'))
          // #1430 mend 3 (F-4): `confirm_current_address` carries the person's own org count, for the account page's words.
          return status(err.status, { message: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) })
        }
        throw err
      }
    },
    {
      body: t.Object({
        email: t.String({ minLength: 3, maxLength: 254 }),
        currentPassword: t.String({ maxLength: 256 }),
      }),
    },
  )
  /**
   * #1426, step 2: the code mailed to the new address and (#1430 F4) the one mailed to the current address
   * come back with the password the person chooses (`address-change.service.ts#confirmAddressChange`): the address
   * changes and is proven, and every other session, provider link and on-prem credential ends. This tab gets a fresh
   * session and refresh token on the person as the change left them, ending when the old one would have, as a password
   * change gives one. ⚠ Bearer only (rule 7), an org session only (N2, above). ⚠ #1430 F8: the membership is read
   * BEFORE the change, and after it commits only a success is answered: a session this tab cannot be given says to sign
   * in again (`signInAgain`).
   */
  .post(
    '/email/confirm',
    async ({ jwt, body, user, headers, cookie, status }) => {
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      if (!user) return status(401, { message: 'Unauthorized' })
      const caller = callerOf(user, null)
      if (!caller?.iid) return status(403, NOT_A_PERSON)
      const ownMember = (m: { identityId?: unknown; isActive?: boolean } | null) => !!m?.isActive && String(m.identityId) === caller.iid
      if (!ownMember(await userDao.findById(user.id))) return status(401, { message: 'Unauthorized' })
      accessAnswerOf(user) // #1628: as a password change
      let identity: Awaited<ReturnType<typeof confirmAddressChange>>
      try {
        identity = await confirmAddressChange(caller.iid, body.code, body.newPassword, { tv: caller.tv, oldCode: body.oldCode })
      } catch (err) {
        if (err instanceof IdentityError) return status(err.status, { message: err.message, code: err.code })
        throw err
      }
      const changed = { person: personSummary(identity) }
      const signInAgain = { ...changed, signInAgain: true, message: 'Your email address was changed. Sign in again with it.' }
      try {
        const exp = caller.exp ?? Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
        const member = await userDao.findById(user.id)
        if (!member || !ownMember(member)) return signInAgain
        const claims = await sessionFor(member, identity)
        const token: string = await jwt.sign({ ...claims, exp })
        setSessionCookie(cookie, token, Math.max(0, exp - Math.floor(Date.now() / 1000)))
        await grantRefreshToken(cookie, claims, headers)
        return { token, user: claims, ...changed }
      } catch (err) {
        logger.warn({ err }, 'An address changed, and its browser could not be signed in again')
        return signInAgain
      }
    },
    {
      body: t.Object({
        code: t.String({ minLength: 1, maxLength: 32 }),
        // #1430 mend 3 (F-5): every request mails the current address a code (mend 2), so the confirmation asks it.
        oldCode: t.String({ minLength: 1, maxLength: 32 }),
        // S-09: the password chosen with the proof is the account's only one.
        newPassword: t.String({ minLength: 12, maxLength: 256 }),
      }),
    },
  )
  /**
   * The person changes their own name: on the person and on their memberships here, so every org
   * they work in shows it, also one whose admin may not change it for them (`identity_shared`). It
   * is no credential: their other sessions stay, and this tab gets a token carrying the new name,
   * ending when the old one would have. Refused on a linked master (`edit_on_lgrai`). ⚠ Bearer only
   * (rule 7), like the password.
   */
  .put(
    '/profile',
    async ({ jwt, body, user, person, headers, status }) => {
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      const caller = callerOf(user, person)
      if (!caller?.iid) return status(403, NOT_A_PERSON)
      accessAnswerOf(user) // #1628: before the name is written; this tab's next session names the role
      try {
        const identity = await changeOwnName(caller.iid, body)
        if (!identity) return status(401, { message: 'Unauthorized' })
        const exp = caller.exp ?? Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
        if (!user) return { token: await jwt.sign({ ...identityClaims(identity), exp }), person: personSummary(identity) }
        const member = await userDao.findById(user.id)
        if (!member) return status(401, { message: 'Unauthorized' })
        const claims = await sessionFor(member, identity)
        return { token: await jwt.sign({ ...claims, exp }), user: claims, person: personSummary(identity) }
      } catch (err) {
        if (err instanceof IdentityError) return status(err.status, { message: err.message, code: err.code })
        throw err
      }
    },
    {
      body: t.Object({
        firstName: t.String({ maxLength: 100 }),
        middleName: t.Optional(t.String({ maxLength: 100 })),
        lastName: t.String({ maxLength: 100 }),
      }),
    },
  )
  /**
   * Forgot password (Phase 4): mail a reset link to the person with this address. The answer is
   * the same whatever the address is, so this cannot be used to learn who has an account; it is
   * limited per address and per IP, in counters of its own (never the sign-in throttle's).
   */
  .post(
    '/password/forgot',
    async ({ body, headers, set }) => {
      // FR-20.42: on a linked master a password is reset on lgrai.app. The same answer for every
      // address, so it says nothing about who has an account here.
      if (isLinkedMaster()) {
        set.status = 409
        return { code: 'edit_on_lgrai', message: new IdentityError('edit_on_lgrai').message, manageOn: linkedServer() }
      }
      const ip = clientIp(headers)
      const retryAfter = await passwordResetRetryAfterSeconds(body.email, ip).catch(() => 0)
      if (retryAfter > 0) {
        set.status = 429
        set.headers['retry-after'] = String(retryAfter)
        return { message: 'Too many requests. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter }
      }
      await recordPasswordResetRequest(body.email, ip).catch(e => console.warn('Reset throttle write failed:', e))
      await requestPasswordReset(body.email).catch(e => console.warn('Password reset request failed:', e))
      return { message: 'If an account uses this address, a link to choose a new password is on its way.' }
    },
    { body: t.Object({ email: t.String({ format: 'email', maxLength: 254 }) }) },
  )
  /** Use a reset link (the token from its fragment) to choose a new password. */
  .post(
    '/password/reset',
    async ({ body, set }) => {
      try {
        await resetPassword(body.token, body.newPassword)
        return { message: 'Your password is set. You can sign in now.' }
      } catch (err) {
        if (err instanceof IdentityError) {
          set.status = err.status
          return { message: err.message, code: err.code }
        }
        throw err
      }
    },
    {
      body: t.Object({
        token: t.String({ minLength: 20, maxLength: 200 }),
        newPassword: t.String({ minLength: 12, maxLength: 256 }),
      }),
    },
  )
  /**
   * Found an organization as the signed-in person (Phase 4), who becomes its admin, and enter it.
   * Rule 3: needs a credential the person owns. ⚠ Bearer only (rule 7).
   */
  .post(
    '/orgs',
    async ({ jwt, body, user, person, headers, cookie, status }) => {
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      const caller = callerOf(user, person)
      if (!caller?.iid) return status(403, NOT_A_PERSON)
      try {
        const { member, identity } = await createOrgForPerson(caller.iid, body)
        return await enterJoined({ jwt, cookie, headers }, member, identity, caller.exp, 'new_org')
      } catch (err) {
        if (err instanceof IdentityError) return status(err.status, { message: err.message, code: err.code })
        throw err
      }
    },
    {
      body: t.Object({
        name: t.String({ minLength: 2, maxLength: 100 }),
        slug: t.String({ minLength: 2, maxLength: 50 }),
        baseCurrency: t.Optional(t.String({ maxLength: 3 })),
        locale: t.Optional(t.String({ maxLength: 5 })),
      }),
    },
  )
  /**
   * Open an activation link (S-06), with the password its reader chooses (#1411). The link proves the mailbox, so the
   * password chosen here becomes the account's only credential: whatever was set before it (a registration at someone
   * else's address, an administrator's password, sessions, refresh families, on-prem credentials, unconfirmed provider
   * links) ends, in one transaction with the activation (`identity.service.ts#provenByMail`). Every session of the
   * person ended with it, so the activating browser is given a fresh one where it can land (`sessionAfterActivation`):
   * the login's answer, with `message`. Every refusal is one answer, so a link says nothing about the account.
   */
  .post(
    '/activate',
    async ({ body, jwt, cookie, headers, status }) => {
      // #1411 (mend 2): the sign-in throttle's mechanism, with keys of its own; only a refused link counts.
      // #1411 (mend 4, finding 5): the lock is read only AFTER a code was refused, never before: a correct code always
      // passes, so nobody at the person's address (a shared NAT, an office) locks them out of their own link. The code is
      // looked up before any password is hashed (`activatePerson`, `activateMembership`), so a locked guesser still costs
      // one indexed read a try, and is answered 429.
      const ip = clientIp(headers)
      const linkOf = 'userId' in body ? body.userId : body.identityId
      const refused = async () => {
        await recordActivationFailure(linkOf, ip).catch(e => console.warn('Activation throttle write failed:', e))
        // A throttle that cannot be read fails OPEN, as the sign-in's does.
        const retryAfter = await activationRetryAfterSeconds(linkOf, ip).catch(e => {
          console.warn('Activation throttle read failed:', e)
          return 0
        })
        if (retryAfter > 0) {
          return status(429, { message: 'Too many attempts. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter })
        }
        return status(400, { message: ACTIVATION_INVALID })
      }
      // B29: the link of a person who registered through a server's invitation and has no membership yet.
      if (!('userId' in body)) {
        const identity = await activatePerson(body.identityId, body.token, body.newPassword)
        if (!identity) return refused()
        return { message: ACTIVATED, ...(await sessionAfterActivation({ jwt, cookie, headers }, identity)) }
      }
      const done = await activateMembership(body.userId, body.token, body.newPassword)
      if (!done) return refused()
      const { member, identity } = done

      // Send success email (non-fatal)
      await sendEmail({
        to: member.email,
        subject: 'Your LGR account is active',
        html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<h2>Account activated, ${member.firstName}!</h2>
<p>Your LGR account is now active. <a href="${config.email.appUrl}/auth/login">Sign in here</a>.</p>
</div>`,
      }).catch(err => console.warn('Failed to send activation success email:', err))

      // A membership no person is linked to (before the identity migration) signs in as it always did.
      if (!identity) return { message: ACTIVATED }
      return { message: ACTIVATED, ...(await sessionAfterActivation({ jwt, cookie, headers }, identity, member)) }
    },
    {
      // S-09: the password chosen here has at least 12 characters (`password-minimum.flow.test.ts`).
      body: t.Union([
        // #1411 (mend 2): a membership's code is 256 bits too (`code.dao.ts`), 43 characters of base64url; it was 7.
        // #1411 (mend 3): the schema bounds the code only; a code of the wrong length (a link mailed before #1411) is a
        // bad link, the service's refusal (400, "Send a new link"), never a 422 the page would read as a bad password.
        t.Object({
          userId: t.String({ maxLength: 24 }),
          token: t.String({ maxLength: 256 }),
          newPassword: t.String({ minLength: 12, maxLength: 256 }),
        }),
        // B29: a person's link (`personActivationUrl`) names the person, not a membership.
        t.Object({
          identityId: t.String({ maxLength: 24 }),
          token: t.String({ maxLength: 256 }),
          newPassword: t.String({ minLength: 12, maxLength: 256 }),
        }),
      ]),
    },
  )
  /**
   * S-06 — mail a new activation link to an account still waiting for one.
   *
   * The register response no longer carries the code, so an expired or lost email has to be
   * recoverable from the email alone. The answer is the same whatever the address is (pending,
   * active, deactivated, unknown) and whatever happened to the send, so this cannot be used to
   * find out who has an account. A per-account cooldown is applied in `resendActivation`.
   * B29: a person who registered through a server's invitation, and so waits in no membership,
   * gets a new link of the person's kind by the same rules.
   */
  .post(
    '/activate/resend',
    async ({ body, headers, status }) => {
      // #1411 (mend 4, finding 4): limited per address and per IP, as a reset request is (`/password/forgot`), in counters
      // of its own: a burst of these never locks anyone out of signing in or of a reset.
      const ip = clientIp(headers)
      const retryAfter = await activationResendRetryAfterSeconds(body.email, ip).catch(e => {
        console.warn('Activation resend throttle read failed:', e)
        return 0
      })
      if (retryAfter > 0) {
        return status(429, { message: 'Too many requests. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter })
      }
      await recordActivationResend(body.email, ip).catch(e => console.warn('Activation resend throttle write failed:', e))
      await resendActivation(body.email).catch(err => console.warn('Activation resend failed:', err))
      return {
        message: 'If an account with this email is waiting for activation, a new activation link is on its way.',
      }
    },
    {
      body: t.Object({
        email: t.String({ format: 'email', maxLength: 254 }),
      }),
    },
  )
  /**
   * Finish an OAuth sign-in. The other half of `GET /api/oauth/callback/:provider`.
   *
   * ## Why the browser has to ask for this
   *
   * The callback sets the session cookie, but the SPAs treat a tab as signed in only when it holds
   * a session token (`ui-shared/session`) and send it as a bearer header (`useHttpClient`). So
   * the token has to reach JavaScript. It used to do that by riding in the
   * redirect URL, which made `…/auth/oauth-callback?token=<attacker's JWT>` a working login for
   * somebody else's account. FR-14.24 closed that pattern everywhere except here, because this
   * is the route whose `token` parameter meant something else.
   *
   * ## Why nothing can be planted now
   *
   * **The request body is empty.** The credential is the `oauth_handoff` cookie, which an
   * attacker cannot set on our origin — so a hand-crafted URL carries nothing to redeem. The
   * cookie is consumed here whatever the outcome, and the server-side record is single use.
   *
   * ⚠ It answers **400**, never 401, when there is nothing to redeem. A 401 from a public route
   * is indistinguishable from the auth guard having bitten, which is exactly what
   * `anonymous-access.flow.test.ts` probes for — and semantically this is "no sign-in in
   * progress", not "your credentials were rejected".
   */
  .post('/oauth-code/redeem', async ({ jwt, cookie, set, headers }) => {
    const code = readFlowCookie(cookie, OAUTH_HANDOFF, headers)
    // Clear it BEFORE anything can return, on every path. Leaving it set after a failure lets
    // the same code be retried, and clearing it only on success is how that happens by accident
    // — the same trap the `oauth_state` nonce is written down for.
    clearFlowCookie(cookie, OAUTH_HANDOFF)

    try {
      const redeemed = await redeemLoginHandoff(code)
      const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS

      if (redeemed.person) {
        // Signed in as a person with no org chosen (multi-org Phase 2): answered like a password
        // sign-in in the same state, an identity-only token and no cookie.
        const identity = await Identity.findById(redeemed.person.iid).lean().exec()
        if (!identity) throw new HandoffError(HANDOFF_REFUSED)
        const token: string = await jwt.sign({ ...redeemed.person, exp })
        await grantRefreshToken(cookie, redeemed.person, headers)
        return {
          token,
          needsOrgChoice: true,
          orgs: orgList(await membershipsOf(identity._id)),
          identity: personSummary(identity),
        }
      }

      const { user, org } = redeemed
      const token: string = await jwt.sign({ ...user, exp })
      setSessionCookie(cookie, token)
      await grantRefreshToken(cookie, user, headers)

      // Audit: login event (Appendix 29 requirement). An OAuth sign-in was never recorded — only
      // `POST /auth/login` was — so the audit log showed no login for anyone using Google.
      await auditSignIn(user, 'oauth')

      const memberships = user.iid ? await membershipsOf(user.iid) : []
      const warehouse = await warehouseFor(memberships, user.orgId)
      return {
        user,
        token,
        org: orgBrief(org, warehouse),
        orgs: user.iid
          ? orgList(memberships, user.orgId)
          : [{ orgId: user.orgId, name: org.name, slug: org.slug, ...(warehouse ? { warehouse } : {}), role: await roleDisplayOfMember(user.id), current: true }],
        needsOrgChoice: false,
        access: await accessAnswerFor(user),
      }
    } catch (err: any) {
      set.status = 400
      return { message: err instanceof HandoffError ? err.message : HANDOFF_REFUSED }
    }
  })
  /**
   * FR-14.14 — the desktop's half of the OAuth sign-in.
   *
   * ⚠ The body carries the code AND the verifier, and both are required. The code arrived over
   * `lgr://login`, a scheme any program on the machine can register; the verifier never left the
   * shell until it put it in a URL FRAGMENT, which no server and no log ever sees. So a program
   * that hijacks the deep link holds a code it cannot redeem (RFC 8252's PKCE principle).
   *
   * ⚠ It answers exactly as `/auth/login` does — the session cookie AND `{ token, user, org }` in
   * the body — because the SPAs treat a tab as signed in only when it holds a session token
   * (`ui-shared/session`) and send it as a bearer header. A cookie alone would leave `lgr-web`
   * looking signed out to its own router.
   *
   * ⚠ 400, never 401, for the same reason the browser redeem gives: a 401 from a public route is
   * indistinguishable from the auth guard having bitten, which `anonymous-access.flow.test.ts`
   * probes for — and this is "that sign-in is not redeemable", not "your credentials failed".
   *
   * 2026-12: the window gets a refresh token of a DESKTOP family (`refresh-scope.ts`). Every
   * refresh re-reads this desktop, as every desktop token does: revoked, re-keyed, re-enrolled or
   * gone, the family ends, so the till's sign-in never outlives its registration.
   */
  .post(
    '/desktop-code/redeem',
    async ({ jwt, cookie, body, set, headers }) => {
      try {
        const { user, org, desktop } = await redeemDesktopHandoff(body.code, body.verifier)

        const ttl = SESSION_TTL_SECONDS
        const token: string = await jwt.sign({ ...user, exp: Math.floor(Date.now() / 1000) + ttl })
        setSessionCookie(cookie, token)
        await grantRefreshToken(cookie, user, headers, desktopScope(desktop))

        // Appendix 29 requires a login event, and a desktop OAuth sign-in is a login.
        createAuditEntry({
          orgId: user.orgId,
          userId: user.id,
          operatorCode: user.operatorCode,
          action: 'login',
          module: 'auth',
          entityType: 'user',
          entityId: user.id,
          entityName: `${user.firstName} ${user.lastName}`,
        })

        return { user, token, org: orgBrief(org, await orgWarehouseOf(user.orgId)), access: await accessAnswerFor(user) }
      } catch (err: any) {
        set.status = 400
        return { message: err instanceof HandoffError ? err.message : HANDOFF_REFUSED }
      }
    },
    {
      body: t.Object({
        code: t.String({ minLength: 20, maxLength: 200 }),
        // RFC 7636 puts the floor at 43 characters; the shell sends 43 (32 random bytes,
        // base64url). Anything shorter is not a verifier anyone generated correctly.
        verifier: t.String({ minLength: 43, maxLength: 200 }),
      }),
    },
  )
  .post('/logout', async ({ cookie, user, headers, jwt }) => {
    // Audit: logout event (Appendix 29 requirement)
    if (user) {
      createAuditEntry({
        orgId: user.orgId,
        userId: user.id,
        operatorCode: user.operatorCode,
        action: 'logout',
        module: 'auth',
        entityType: 'user',
        entityId: user.id,
        entityName: `${user.firstName} ${user.lastName}`,
      })
    }
    // The refresh family this browser holds ends: no tab of it signs in again without a password or a provider. Not
    // when it is another person's, who signed in later in this browser (`revokeRefreshFamilyOf`): their cookie stays.
    const refresh = refreshCookieValue(cookie, headers)
    if (refresh) {
      const ended = await revokeRefreshFamilyOf(refresh, await bearerPersonOf(jwt, headers.authorization)).catch(err => {
        logger.warn({ err }, 'Revoking the refresh family on sign-out failed')
        return 'unknown' as const
      })
      if (ended !== 'other_person') clearRefreshCookie(cookie)
    }
    clearSessionCookie(cookie)
    return { message: 'Logged out' }
  })
  .get('/me', async ({ user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    const org = await orgDao.findById(user.orgId)
    // The person behind this membership, for the account page: never the hash, only whether
    // there is one and who set it.
    const person = user.iid ? await Identity.findById(user.iid).select('+password').lean().exec() : null
    // Owner, 2026-12-13: the top bar names the org by its own warehouse (`orgWarehouses`).
    const warehouse = org ? await orgWarehouseOf(user.orgId) : undefined

    return {
      identity: person
        ? {
            ...personSummary(person),
            middleName: person.middleName ?? null,
            emailVerified: person.emailVerified,
            hasPassword: !!person.password,
            passwordSetBy: person.passwordSetBy ?? null,
            providers: (person.oauthProviders ?? []).map(l => ({ provider: l.provider, verified: l.verified })),
            // FR-20.42: on a linked master, where the person's name, email and password are changed.
            manageOn: linkedServer(),
          }
        : null,
      user,
      // FR-27.5: the session's grant, read live from its role. The SPA follows it, and refetches this when a response's
      // `x-access-version` changes. Null: the person holds no role (FR-27 P3-5: the token says nothing of it).
      access: accessAnswerOf(user),
      org: org
        ? {
            ...orgBrief(org, warehouse),
            taxNumber: (org as any).taxNumber || undefined,
            vatNumber: (org as any).vatNumber || undefined,
            email: (org as any).email || undefined,
            phone: (org as any).phone || undefined,
            website: (org as any).website || undefined,
            representative: (org as any).representative || undefined,
            placeOfIssue: (org as any).placeOfIssue || undefined,
            activityCode: (org as any).activityCode || undefined,
            addresses: (org as any).addresses || [],
            bankDetails: (org as any).bankDetails || [],
            // #1402: the zone as `orgBrief` says it (one this runtime knows, or Bulgarian time), never the raw stored value.
            settings: { ...(settingsForClient((org as any).settings) || {}), timezone: orgBrief(org, warehouse).settings.timezone },
          }
        : null,
    }
  }, { isSignIn: true })
