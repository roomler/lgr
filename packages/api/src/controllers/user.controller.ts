import { Elysia, t } from 'elysia'
import { can } from 'services/biz/access/evaluate'
import { AuthService } from '../auth/auth.service.js'
import { publicUser, userDao, USER_PUBLIC_PROJECTION } from 'services/dao/user.dao'
import { User } from 'db/models'
import { paginateQuery } from 'services/utils/pagination'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { RoleRefusal, assertAssignable, assertNotLastAdministrator, auditRoleGiven, namedRoleId, roleChange, roleChanged, startingRoleFields, startingRoleOf, writeRoleChange, type RoleChange, type StartingRole } from 'services/biz/access/role.service'

import { allocateOperatorCode } from 'services/biz/sequence.service'
import {
  IdentityError,
  createIdentity,
  discardIdentity,
  emailInUse,
  normalizeEmail,
  peopleSharedElsewhere,
  peopleWithProvenAddress,
  planAdminIdentityEdit,
  unchangedPersonFields,
} from 'services/biz/identity/identity.service'
import { endSessionsOf, forgetMembership } from 'services/biz/identity/session.service'
import { addExistingMember, personAddressOf, requestPasswordReset } from 'services/biz/identity/account.service'
import { adminResetRetryAfterSeconds, recordAdminReset } from 'services/biz/login-throttle.service'
import { adminActivated } from 'services/biz/auth.service'
import { isEmailAddress } from 'services/biz/invite-email.service'
import { isLinkedMaster, linkedServer } from 'services/biz/node/link'
import { inTransaction } from 'services/biz/transaction'

/** An identity refusal as the HTTP answer: its status, and a code the UI can act on. */
const refused = (err: unknown) =>
  err instanceof IdentityError ? { status: err.status, body: { code: err.code, message: err.message } }
    : err instanceof RoleRefusal ? { status: err.status, body: err.body } : null

/**
 * FR-27.3 (#529): a body names the person's role by `roleId`, or by `roleKey` (a built-in role's template key, the same
 * in every org: `role.service#namedRoleId` checks it, 422 `unknown_role_key`). Free text in the schema so that an
 * unknown key gets that code, not the schema's bare 422.
 */
const roleKeyField = t.Optional(t.String({ minLength: 1, maxLength: 64 }))

/** FR-27 P3-5: the legacy sets and permissions cannot be written any more; refused, never dropped. */
const LEGACY_FIELDS = { code: 'legacy_role_field', message: 'Give the person a role (roleId): permission sets and permissions are no longer written.' }

/**
 * #866: the legacy role key is refused, never dropped or converted, as invitations refuse `assignRole`: a caller that
 * named one and got 200 would believe the person has it. Until 2026-11 it named the built-in role of that key.
 */
const LEGACY_ROLE = { code: 'legacy_role_field', message: 'Name the role by its id (roleId) or its key (roleKey): a legacy role (role) is no longer accepted.' }

export const userController = new Elysia({ prefix: '/org/:orgId/user' })
  .use(AuthService)
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    const filter: Record<string, any> = { orgId }
    if (query.includeDeactivated !== 'true') {
      filter.isActive = true
    }
    // FR-11.3 (#21) — security rider. This list had NO projection and `password` has no
    // `select: false`, so every caller of this endpoint was receiving bcrypt hashes. The
    // digest's recipient picker is what put a browser in front of it. Nothing reads
    // `password` from this response (verified), so the projection is unconditional.
    // S-14: the provider tokens an OAuth link has room for are excluded with it.
    const result = await paginateQuery(User, filter, query, { select: USER_PUBLIC_PROJECTION })
    // Multi-org (rule 2): who also works in another org. Their password, email and name are theirs
    // alone, and the admin screen disables those fields for them (never which other org it is);
    // on the admin's own row, only the email.
    // B40 (mend 5): a join of another organisation recorded for them counts too (`peopleSharedElsewhere`).
    const people = result.items.map((u: any) => u.identityId).filter(Boolean)
    const [shared, proven] = await Promise.all([peopleSharedElsewhere(people, orgId), peopleWithProvenAddress(people)])
    // #1411 (mend 5): `addressProven`: the person confirmed their address, so their password and address are theirs, and
    // the form offers "Send a reset link" instead (`adminCredentialsRefusal`).
    const users = result.items.map((u: any) => ({
      ...u,
      multiOrg: !!u.identityId && shared.has(String(u.identityId)),
      addressProven: !!u.identityId && proven.has(String(u.identityId)),
    }))
    // FR-20.42 (B29): on a linked server a newcomer is invited and accepts on lgrai.app; the page offers that instead
    // of the user form. Absent on the cloud and on a server that is not linked.
    return { ...result, users, items: users, ...(isLinkedMaster() ? { viaCloud: true } : {}) }
  }, { isSignIn: true })
  .post(
    '/',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'users.edit')) return status(403, { message: 'Admin only' })
      // FR-20.42 (B29): a linked master's people are lgrai.app's, so a new one is invited and accepts there. Answered
      // before a person is read, so nothing is written and no operator code is taken. `manageOn` names lgrai.app.
      if (isLinkedMaster()) {
        const r = refused(new IdentityError('invite_only'))!
        return status(r.status, { ...r.body, manageOn: linkedServer() })
      }
      if (body.role !== undefined) return status(422, LEGACY_ROLE)

      // ⚠ Multi-org: an admin never attaches a person who already has an account (here or, before
      // the migration, as a user anywhere). Whoever could then set their password would have every
      // org they work in. They are invited instead, and join by proving it is them.
      if (await emailInUse(body.email)) {
        const r = refused(new IdentityError('identity_exists'))!
        return status(r.status, r.body)
      }
      // FR-27.3: a role named here (`roleId`, or `roleKey`: the built-in role of that key) must be one the admin may
      // give, before anything is created.
      const { roleId: _roleId, roleKey: _roleKey, role: _legacyKey, ...fields } = body
      // #1628: and it is read here, named or not: the membership is written with it, and nothing after asks for a role.
      let start: StartingRole | null
      let named: StartingRole['role'] | undefined
      try {
        const roleId = await namedRoleId(orgId, body)
        if (roleId) named = await assertAssignable(user as any, orgId, roleId)
        start = named ? { role: named, chosen: true } : await startingRoleOf(orgId, {})
      } catch (e) {
        if (e instanceof RoleRefusal) return status(e.status, e.body)
        throw e
      }

      const hashedPassword = await Bun.password.hash(body.password)

      let identity
      try {
        identity = await createIdentity(
          {
            email: body.email,
            password: hashedPassword,
            passwordSetBy: 'admin',
            passwordSetByOrgId: orgId,
            firstName: body.firstName,
            middleName: body.middleName,
            lastName: body.lastName,
            isActive: true,
          },
          'identity_exists',
        )
      } catch (err) {
        const r = refused(err)
        if (r) return status(r.status, r.body)
        throw err
      }

      let created
      try {
        // Auto-assign operator code (4-digit, SUPTO requirement)
        const operatorCode = await allocateOperatorCode(orgId)

        created = await userDao.create({
          ...fields,
          email: normalizeEmail(body.email),
          password: hashedPassword, // the legacy copy, kept in step until it is retired
          identityId: identity._id,
          operatorCode,
          orgId: orgId as unknown as import('mongoose').Types.ObjectId,
          isActive: true,
          // FR-27 P3-5 (#529): no legacy role, sets or permissions. The role opens the role history.
          ...startingRoleFields(start, user.id),
        })
      } catch (err) {
        await discardIdentity(identity._id)
        throw err
      }

      createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'admin', entityType: 'user', entityId: String(created._id), entityName: `${body.firstName} ${body.lastName}` })
      if (named) auditRoleGiven(user as any, orgId, created, named)

      // Never echo the hash back — the same rule as the list (FR-11.3) and the `/:userId` routes.
      return { user: publicUser(created.toJSON() as Record<string, any>) }
    },
    {
      isSignIn: true,
      body: t.Object({
        email: t.String({ format: 'email' }),
        username: t.String({ minLength: 3 }),
        // S-09: the rule a password change and a reset already apply (12; was 6 here).
        password: t.String({ minLength: 12, maxLength: 256 }),
        firstName: t.String({ minLength: 1 }),
        middleName: t.Optional(t.String()),
        lastName: t.String({ minLength: 1 }),
        position: t.Optional(t.String()),
        // #866: declared only to be refused (422 `legacy_role_field`): a schema drops what it does not name.
        role: t.Optional(t.Unknown()),
        // FR-27.3: the person's role, by id or by its built-in template key; one of the two.
        roleId: t.Optional(t.String()),
        roleKey: roleKeyField,
      }),
    },
  )
  /**
   * Owner, 2026-12-13: add a person who already has an LGR account, without an invitation
   * (`account.service#addExistingMember`): whoever may invite, a role within their reach, and only someone they already
   * work with; any other address gets one answer (`invite_instead`), and the page offers the invitation. The answer is
   * the member as the list shows one.
   */
  .post(
    '/add-existing',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'invites.manage')) return status(403, { message: 'Admin only' })
      // FR-20.42 (B29): a linked server's people are lgrai.app's: one reaches it by an invitation accepted there, as its
      // Add user says. Answered before a person is read.
      if (isLinkedMaster()) {
        const r = refused(new IdentityError('invite_only'))!
        return status(r.status, { ...r.body, manageOn: linkedServer() })
      }
      const email = body.email.trim()
      if (!isEmailAddress(email)) return status(422, { code: 'invalid_email', message: 'Enter the email address of the person to add.' })
      try {
        const added = await addExistingMember(user, orgId, { email, roleId: body.roleId })
        // #1411 (mend 5, N2): a person whose address nothing proved is not added; they were mailed an invitation, which
        // proves it at its acceptance. Its code is in no answer: it goes only by mail to the address.
        if ('invited' in added) {
          return { invited: true, inviteId: String(added.invite._id), ...(added.email ? { email: added.email } : {}), message: 'We sent them an invitation to confirm their email.' }
        }
        const { member, reactivated } = added
        // `multiOrg`: they work in another org of the actor's, which is what let them be added.
        return { user: { ...publicUser(member.toJSON() as Record<string, any>), multiOrg: true }, reactivated }
      } catch (e) {
        if (e instanceof RoleRefusal) return status(e.status, e.body)
        const r = refused(e)
        if (r) return status(r.status, r.body)
        throw e
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        email: t.String({ minLength: 1, maxLength: 320 }),
        roleId: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
      }),
    },
  )
  // ⚠ S-21: every `/:userId` lookup below carries `orgId`. The tenant guard proves only that the
  // caller belongs to `:orgId` — their own org — so a lookup by `_id` alone let an admin of any
  // org (and anyone may register one) read, rewrite and deactivate another org's users.
  .get('/:userId', async ({ params: { orgId, userId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    const found = await userDao.findInOrg(userId, orgId)
    if (!found) return status(404, { message: 'User not found' })

    return { user: found }
  }, { isSignIn: true })
  .put(
    '/:userId',
    async ({ params: { orgId, userId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'users.edit')) return status(403, { message: 'Admin only' })

      const existing = await userDao.findInOrg(userId, orgId)
      if (!existing) return status(404, { message: 'User not found' })

      const updateData: Record<string, unknown> = { ...body }
      for (const field of unchangedPersonFields(existing, body)) delete updateData[field]
      delete updateData.password // set below, from the identity edit's one hash
      // FR-27 P3-5 (#529): nothing of the legacy model is written onto a person.
      delete updateData.role
      delete updateData.roleId
      delete updateData.roleKey
      delete updateData.permissions
      delete updateData.permissionSetIds

      if (body.permissions !== undefined || body.permissionSetIds !== undefined) return status(422, LEGACY_FIELDS)
      if (body.role !== undefined) return status(422, LEGACY_ROLE)
      // FR-27.3: the person's one role, by `roleId` or `roleKey`. role.service holds it to FR-27.8 (not your own,
      // nothing beyond your own, the Administrator's only an Administrator's, never the last Administrator's).
      const actor = user as Parameters<typeof roleChange>[0]
      let roleId: string | undefined
      try {
        roleId = await namedRoleId(orgId, body)
        if (roleId) await roleChange(actor, orgId, userId, roleId)
      } catch (e) {
        if (e instanceof RoleRefusal) return status(e.status, e.body)
        throw e
      }
      // The Users form's Active switch, turned off.
      if (body.isActive === false && existing.isActive !== false) {
        try {
          await assertNotLastAdministrator(orgId, userId)
        } catch (e) {
          if (e instanceof RoleRefusal) return status(e.status, e.body)
          throw e
        }
      }

      // ⚠ An admin may not change their OWN role (`roleChange` refuses it, `own_role`): the single-admin org would be
      // one save away from having no admin at all. The role history (Appendix 29) is `roleChange`'s.

      // The person's own fields last, once every check above has passed: they may live on an
      // identity this org does not own (refused while the person is active in another org, except
      // the admin's own name on their own row: the session's person says who that is).
      // ⚠ #1832: the role, the person and the membership are written together or not at all. Each was a write of its own,
      // so a user name another member holds, refused last, left the new role, address, name and password behind. The
      // refusals above are asked again inside: another save may have come between.
      let updated: Awaited<ReturnType<typeof userDao.updateInOrg>> = null
      let given: RoleChange | null = null
      let switchedOff = false
      let switchedOn = false
      try {
        const plan = await planAdminIdentityEdit(existing, orgId, {
          password: body.password,
          email: body.email,
          firstName: body.firstName,
          middleName: body.middleName,
          lastName: body.lastName,
        }, { iid: user.iid })
        if (plan.applied.passwordHash) updateData.password = plan.applied.passwordHash
        if (existing.identityId) {
          // A linked membership carries the identity's (normalised) address, never a re-cased one.
          delete updateData.email
          if (plan.applied.email) updateData.email = plan.applied.email
        }
        updated = await inTransaction(async session => {
          // #1835: switched off or on is told from the row as it is now, not from the one read before the checks.
          const now = await userDao.findInOrg(userId, orgId, session)
          if (!now) return null
          switchedOff = body.isActive === false && now.isActive !== false
          switchedOn = body.isActive === true && now.isActive === false
          given = roleId ? await roleChange(actor, orgId, userId, roleId, session) : null
          if (given) await writeRoleChange(orgId, given, session)
          if (switchedOff) await assertNotLastAdministrator(orgId, userId, session)
          await plan.write?.(session)
          return userDao.updateInOrg(userId, orgId, {
            ...updateData,
            // ⚠ Switched off is deactivated, and says when, as the DELETE below does. Without the date the membership
            // read as one still waiting for its first activation, which is the person's own to finish.
            ...(switchedOff ? { deactivatedAt: new Date() } : {}),
            // Switched on again: the date goes, so the next switching off is told from this one.
            ...(switchedOn ? { deactivatedAt: null } : {}),
          }, session)
        }, { attempts: 1 }) // a name that is taken stays taken
        plan.written()
      } catch (err) {
        const r = refused(err)
        if (r) return status(r.status, r.body)
        throw err
      }
      if (!updated) return status(404, { message: 'User not found' })
      if (given) roleChanged(actor, orgId, given)
      // #1411 (mend 2): the person goes live without a password their registrant chose; they choose theirs by the link.
      if (switchedOn) await adminActivated(updated, orgId)
      // They may do nothing here any more: the sessions they hold end. A change of role is live (FR-27.5).
      if (switchedOff) await endSessionsOf(existing.identityId)
      // And this membership's own session, person or none: read afresh on its next request here.
      if (body.isActive !== undefined) forgetMembership(userId)

      createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'admin', entityType: 'user', entityId: userId, entityName: `${updated.firstName} ${updated.lastName}` })

      return { user: updated.toJSON() }
    },
    {
      isSignIn: true,
      body: t.Object({
        email: t.Optional(t.String({ format: 'email' })),
        username: t.Optional(t.String({ minLength: 3 })),
        password: t.Optional(t.String({ minLength: 12, maxLength: 256 })), // S-09
        firstName: t.Optional(t.String()),
        middleName: t.Optional(t.String()),
        lastName: t.Optional(t.String()),
        position: t.Optional(t.String()),
        isActive: t.Optional(t.Boolean()),
        // FR-27 P3-5 and #866: declared only to be refused (422 `legacy_role_field`): a schema drops what it does not name.
        role: t.Optional(t.Unknown()),
        permissions: t.Optional(t.Array(t.String())),
        permissionSetIds: t.Optional(t.Array(t.String())),
        roleId: t.Optional(t.String()),
        roleKey: roleKeyField,
      }),
    },
  )
  /**
   * #1411 (mend 5, finding G): "Send a reset link". A person whose address is proven sets their own password, and an
   * administrator's `PUT` of it is refused (`credentials_are_theirs`); this mails them the reset link instead, to the
   * address they hold, which only its reader can use. Any member's person may be sent one (a reset link changes nothing
   * until it comes back), so it asks `users.edit` and nothing of the person. Limited in keys of its own
   * (`adminResetRetryAfterSeconds`), so the person's own "Forgot password" keeps its allowance: per org and address,
   * under a per-address ceiling (#1426).
   */
  .post('/:userId/reset-link', async ({ params: { orgId, userId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'users.edit')) return status(403, { message: 'Admin only' })
    // FR-20.42: on a linked server a person's password is lgrai.app's, and so is its reset.
    if (isLinkedMaster()) {
      const r = refused(new IdentityError('edit_on_lgrai'))!
      return status(r.status, { ...r.body, manageOn: linkedServer() })
    }
    const existing = await userDao.findInOrg(userId, orgId)
    if (!existing) return status(404, { message: 'User not found' })
    const address = await personAddressOf(existing.identityId)
    if (!address) return status(422, { code: 'no_person', message: 'This membership has no account to send a link to yet.' })
    // A throttle that cannot be read fails OPEN, as the sign-in's does.
    // #1426: per org and address, under a per-address ceiling: another org's administrator never spends this one's.
    const retryAfter = await adminResetRetryAfterSeconds(orgId, address).catch(e => {
      console.warn('Reset throttle read failed:', e)
      return 0
    })
    if (retryAfter > 0) {
      return status(429, { message: 'Several links went to this person recently. Try again later.', code: 'too_many_attempts', retryAfterSeconds: retryAfter })
    }
    await recordAdminReset(orgId, address).catch(e => console.warn('Reset throttle write failed:', e))
    await requestPasswordReset(address)
    createAuditEntry({ orgId, userId: user.id, action: 'email', module: 'admin', entityType: 'user', entityId: userId, entityName: `${existing.firstName} ${existing.lastName}` })
    return { message: 'We sent them a link to choose a new password.' }
  }, { isSignIn: true })
  // Soft-delete: deactivate instead of hard delete (Appendix 29 compliance)
  .delete('/:userId', async ({ params: { orgId, userId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'users.edit')) return status(403, { message: 'Admin only' })

    // #1835: judged where it is written, as the switch of the form above is.
    let existing: Awaited<ReturnType<typeof userDao.findInOrg>> = null
    try {
      existing = await inTransaction(async session => {
        const now = await userDao.findInOrg(userId, orgId, session)
        if (!now) return null
        await assertNotLastAdministrator(orgId, userId, session)
        // Soft delete: set isActive=false and deactivatedAt
        await userDao.updateInOrg(userId, orgId, { isActive: false, deactivatedAt: new Date() }, session)
        return now
      })
    } catch (e) {
      if (e instanceof RoleRefusal) return status(e.status, e.body)
      throw e
    }
    if (!existing) return status(404, { message: 'User not found' })
    // The sessions the person holds end with it, as on a change of what they may do (FR-26.9.4).
    if (existing.isActive !== false) await endSessionsOf(existing.identityId)
    // And this membership's own session, person or none: read afresh on its next request here.
    forgetMembership(userId)

    createAuditEntry({ orgId, userId: user.id, action: 'deactivate', module: 'admin', entityType: 'user', entityId: userId, entityName: `${existing.firstName} ${existing.lastName}` })

    return { message: 'User deactivated' }
  }, { isSignIn: true })
