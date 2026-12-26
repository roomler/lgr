import { Elysia, t } from 'elysia'
import { RoleRefusal, assertAssignable, defaultRoleOf, mayAssign } from 'services/biz/access/role.service'
import { Role, type IInvite } from 'db/models'
import { roleDisplay } from 'config/access'
import { can } from 'services/biz/access/evaluate'
import { accessAnswerOf } from 'services/biz/access/live'
import { AuthService } from '../auth/auth.service.js'
import { inviteDao, isWithheldInviteCode } from 'services/dao/invite.dao'
import { orgDao } from 'services/dao/org.dao'
import { userDao } from 'services/dao/user.dao'
import { Invite } from 'db/models'
import { sessionFor } from 'services/biz/auth.service'
import { identityClaims } from 'services/biz/identity/session.service'
import { SESSION_TTL_SECONDS, setSessionCookie } from '../auth/session-cookie.js'
import { paginateQuery } from 'services/utils/pagination'
import { logger } from 'services/logger'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { IdentityError } from 'services/biz/identity/identity.service'
import { isLinkedMaster, linkedServer } from 'services/biz/node/link'
import { confirmJoinByInvite, joinOrgByInvite } from 'services/biz/identity/account.service'
import { personNameOf, settleJoin } from 'services/biz/identity/member-join.service'
import { inviteUrl, isEmailAddress, mailInvite } from 'services/biz/invite-email.service'
import { heldMember, memberItemFree, memberRequestRefusal, proposeForMember, proposeInvitation, renewMemberItem } from 'services/biz/relay/invite-proposal.service'
import { normalizeEmail } from 'services/biz/identity/email'
import { listInvitations, withdrawInvitation } from 'services/biz/relay/invite-items.service'
import { BEARER_REQUIRED, NOT_A_PERSON, bearerPresent, callerOf, enterJoined, grantRefreshToken } from '../auth/session-answer.js'

/** The role an invitation gives, for display (`roleDisplay`); empty when it names none (FR-27 P3-9: no legacy key). */
async function inviteRoleDisplay(invite: Pick<IInvite, 'orgId' | 'assignRoleId'>): Promise<string> {
  const role = invite.assignRoleId
    ? await Role.findOne({ _id: invite.assignRoleId, orgId: invite.orgId }, { name: 1, isBuiltin: 1, templateKey: 1 }).lean().exec()
    : null
  return role ? roleDisplay(role) : ''
}

/** B40: an invitation for a member who has one already, waiting, recorded or accepted. */
const MEMBER_INVITED = { code: 'member_invited', message: 'This member has an invitation to lgrai.app already: see Invitations.' }

/**
 * B40 (mend 4): a listed invitation row, without the code (and so the link) of a member's invitation. #1411 (mend 4): nor
 * a backup bundle's stand-in (`withheld-…`), which a restore before mend 4 wrote as a row's code: it opens nothing.
 */
function listedRow<T extends { existingMember?: boolean; code?: string }>(row: T): T | Omit<T, 'code'> {
  if (row.existingMember !== true && !isWithheldInviteCode(row.code)) return row
  const { code: _code, ...rest } = row
  return rest
}

/** B29: where a join stands, and the code of why it was refused or ended (`joinReason`), never more. */
function joinShown(join: NonNullable<IInvite['join']>): { joinState: string; joinReason?: string } {
  return { joinState: join.state, ...(join.reason ? { joinReason: join.reason } : {}) }
}

export const inviteController = new Elysia()
  .use(AuthService)
  // Public: get invite info by code
  .get(
    '/invite/:code',
    async ({ params: { code }, status }) => {
      const invite = await inviteDao.findByCode(code)
      if (!invite) return status(404, { message: 'Invite not found' })

      const org = await orgDao.findById(invite.orgId)
      if (!org) return status(404, { message: 'Organization not found' })

      const inviter = await userDao.findById(invite.inviterId)
      const validation = inviteDao.validate(invite)
      // FR-20.42 (B29): an invitation the org's server proposed joins there. Its page shows the server's role label
      // and, once used, where the join stands; never the proposal's, the server's or the role's id. A join that no
      // server took is settled first.
      const fromServer = invite.origin === 'node'
      const join = fromServer ? await settleJoin(invite) : undefined

      return {
        code: invite.code,
        orgName: org.name,
        orgSlug: org.slug,
        inviterName: inviter
          ? `${inviter.firstName} ${inviter.lastName}`
          : (await personNameOf(invite.inviterIdentityId)) ?? 'Unknown',
        isValid: validation.valid,
        status: invite.status,
        targetEmail: invite.targetEmail || null,
        // FR-27 P3-5: the role it gives, for display (a built-in by its key, any other by its name); an invitation
        // from before names only its legacy key.
        role: await inviteRoleDisplay(invite),
        joinsOn: fromServer ? 'server' : 'here',
        ...(fromServer ? { roleLabel: invite.roleLabel ?? null, ...(join ? joinShown(join) : {}) } : {}),
      }
    },
  )
  /**
   * Accept an invitation as the signed-in person (multi-org Phase 4): a membership in the invite's
   * org with the invite's role, then a session in it. The invite must still be valid, a pinned one
   * must name the person's address, and rule 3 holds (a credential the person owns). The invite is
   * consumed before the membership exists, so a single-use one cannot admit two. ⚠ Bearer only.
   */
  .post('/invite/:code/accept', async ({ params: { code }, jwt, user, person, headers, cookie, status }) => {
    // FR-20.42 (B29): a linked master's invitations are accepted on lgrai.app (`manageOn`), whatever the code: it is
    // not looked up, and nothing is written. Its own invitation rows admit nobody on any path (`inviteDao.findByCode`).
    if (isLinkedMaster()) {
      const refusal = new IdentityError('accept_on_cloud')
      return status(refusal.status, { code: refusal.code, message: refusal.message, manageOn: linkedServer() })
    }
    if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
    const caller = callerOf(user, person)
    if (!caller?.iid) return status(403, NOT_A_PERSON)
    try {
      const joined = await joinOrgByInvite(caller.iid, code)
      // FR-20 B40 (mend 4): a member's invitation waits for the code mailed to the invited address. The code is in no answer.
      // #1411 (mend 3): so does an invitation pinned to an address the person has not proven (`confirms: 'address'`).
      if ('joined' in joined && joined.joined === 'confirm') {
        return status(202, { joined: 'confirm', confirms: joined.confirms, org: { name: joined.org.name, slug: joined.org.slug }, expiresAt: joined.expiresAt })
      }
      // FR-20.42 (B29): the org's server makes the membership when it takes the join; there is none to enter yet.
      if ('joined' in joined) return status(202, { joined: joined.joined, org: { name: joined.org.name, slug: joined.org.slug } })
      return await enterJoined({ jwt, cookie, headers }, joined.member, joined.identity, caller.exp, 'join')
    } catch (err) {
      if (err instanceof IdentityError) return status(err.status, { message: err.message, code: err.code })
      throw err
    }
  })
  /**
   * FR-20 B40 (mend 4): the code mailed to the invited address when the signed-in person accepted a member's
   * invitation comes back. Only then is the join recorded (202 pending), proving that this person read the member's
   * mailbox at this acceptance. ⚠ Bearer only, as the acceptance.
   *
   * Mend 6: with the new password the person chose here, which the record makes the account's only credential: every
   * session of the person ends, this one too, so this browser is given a fresh one where it is (`token`, the cookie and
   * a refresh token), as a password change gives one.
   *
   * #1411 (mend 3): the code of an invitation pinned to an address the person had not proven comes back here too. It
   * proves the address (the same reset-grade step), and the invitation is accepted then: an org whose home is here
   * answers the session in the org it joined, as an acceptance does; a server's invitation answers its pending join.
   */
  .post(
    '/invite/:code/confirm',
    async ({ params: { code }, body, jwt, user, person, headers, cookie, status }) => {
      if (isLinkedMaster()) {
        const refusal = new IdentityError('accept_on_cloud')
        return status(refusal.status, { code: refusal.code, message: refusal.message, manageOn: linkedServer() })
      }
      if (!bearerPresent(headers.authorization)) return status(401, BEARER_REQUIRED)
      const caller = callerOf(user, person)
      if (!caller?.iid) return status(403, NOT_A_PERSON)
      accessAnswerOf(user) // #1628: every session ends with it, this one too; its next one names the role
      try {
        const joined = await confirmJoinByInvite(caller.iid, code, body.confirmation, body.newPassword, user?.id)
        // #1411 (mend 3): a membership here, made once the address was proven: the session in it (the person's new one).
        if (joined.joined === 'here') return await enterJoined({ jwt, cookie, headers }, joined.member, joined.identity, undefined, 'join')
        const answer = { joined: joined.joined, org: { name: joined.org.name, slug: joined.org.slug } }
        if (!joined.identity) return status(202, answer)
        const exp = caller.exp ?? Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
        // #1628: the join is recorded and the password set: with the role unread now, this browser goes on as the person.
        const claims = joined.member && (await sessionFor(joined.member, joined.identity).catch((err: unknown) => {
          logger.warn({ err, identityId: caller.iid }, 'Join recorded, and its browser goes on as the person: the session could not be made')
          return null
        }))
        if (claims) {
          const token: string = await jwt.sign({ ...claims, exp })
          setSessionCookie(cookie, token, Math.max(0, exp - Math.floor(Date.now() / 1000)))
          await grantRefreshToken(cookie, claims, headers)
          return status(202, { ...answer, token, user: claims })
        }
        const personClaims = identityClaims(joined.identity)
        await grantRefreshToken(cookie, personClaims, headers)
        return status(202, { ...answer, token: await jwt.sign({ ...personClaims, exp }) })
      } catch (err) {
        if (err instanceof IdentityError) return status(err.status, { message: err.message, code: err.code })
        throw err
      }
    },
    {
      // S-09: the new password has at least 12 characters (and the service says so in the person's words to a direct caller).
      body: t.Object({ confirmation: t.String({ minLength: 1, maxLength: 32 }), newPassword: t.String({ minLength: 12, maxLength: 256 }) }),
    },
  )
  // Admin: list org invites
  .get(
    '/org/:orgId/invite',
    async ({ params: { orgId }, user, status, query }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'invites.manage')) return status(403, { message: 'Admin only' })
      // B29: a linked server's invitations are its proposals to the cloud (its `invite` items), never rows.
      // `viaCloud` tells the page that people come through the cloud, which an empty list cannot.
      // #1412: the viewer's person decides which other organisations a member's waiting join may name (`waitsFor`).
      if (isLinkedMaster()) return { ...(await listInvitations(orgId, query, new Date(), user.iid)), viaCloud: true }

      const filter: Record<string, any> = { orgId }
      // FR-27 P3-7: an invite's `legacyArchive` (migration 0017) is never sent. No schema names it since P3-9, and
      // migration 0020 drops it; until it has run on this node, the projection still keeps it out.
      const result = await paginateQuery(Invite, filter, query, { select: '-legacyArchive' })
      // FR-20 B40 (mend 4): a member's invitation gives whoever opens it the membership its server holds, so its code is
      // never listed, to anyone: the code goes only by mail to the member's address (`listedRow`).
      const items = (result.items as Array<{ existingMember?: boolean; code?: string }>).map(listedRow)
      return { ...result, invites: items, items }
    },
    { isSignIn: true },
  )
  // Admin: create invite
  .post(
    '/org/:orgId/invite',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'invites.manage')) return status(403, { message: 'Admin only' })
      // Who gives the role (FR-27.8), as `role.service` reads the session's person.
      const actor = user as any

      // #510: an address that is sent must be one. A blank one used to make the invite an open link
      // with unlimited uses, which anyone holding it could join through.
      const targetEmail = body.targetEmail === undefined ? undefined : body.targetEmail.trim()
      if (targetEmail !== undefined && !isEmailAddress(targetEmail)) {
        return status(422, { code: 'invalid_email', message: 'Enter the address the invitation is for' })
      }
      // FR-27 P3-3 (#529): an invitation names a role (`assignRoleId`), one the admin may give (FR-27.8). The legacy
      // `assignRole` is refused, never dropped: a caller that named one and got 200 would believe the invitee gets it.
      if (body.assignRole !== undefined) {
        return status(422, { code: 'legacy_role_field', message: 'Name the role by its id (assignRoleId): a legacy role (assignRole) is no longer accepted.' })
      }
      // B40: on a linked server, an invitation that gives its person to a member this server made before B29. The
      // member keeps the role they hold, so the body names none; anywhere else a person is made by the invitation.
      if (body.memberId !== undefined) {
        if (!isLinkedMaster()) return status(422, { code: 'member_invite_linked_only', message: 'Only a server linked to lgrai.app invites a member it holds.' })
        if (body.assignRoleId !== undefined) return status(422, { code: 'member_keeps_role', message: 'A member keeps the role they hold: the invitation names none.' })
        const member = await heldMember(orgId, body.memberId)
        if (!member) return status(404, { code: 'member_not_found', message: 'This organization has no such member.' })
        // Whoever accepts takes the membership with its role, so the inviter may give that role (FR-27.8), as for any
        // invitation. A membership with no person keeps its own address, which `users.edit` may change, whatever role
        // the member holds: without this, an editor could aim a higher role's invitation at an address of their own.
        if (member.roleId) {
          try {
            await assertAssignable(actor, orgId, member.roleId)
          } catch (e) {
            if (e instanceof RoleRefusal) return status(e.status, e.body)
            throw e
          }
        }
        // Whoever accepts becomes the person of that membership, with its role: the invitation goes to the address
        // this server holds for the member, so that an inviter never chooses who that is.
        if (!member.address || (targetEmail !== undefined && normalizeEmail(targetEmail) !== member.address)) {
          return status(422, { code: 'member_address', message: 'A member is invited at the address this server holds for them.' })
        }
        const request = { orgId, inviter: { id: user.id, iid: user.iid }, maxUses: body.maxUses, expiresInHours: body.expiresInHours }
        // Mend 4 (F4): the request is checked BEFORE a spent item is freed, as the plain path checks it before it writes:
        // a refused re-invitation leaves the member's item exactly as it was.
        const refused = memberRequestRefusal(request)
        if (refused) return status(refused.status, refused.body)
        // #1464 mend 1 (F2): what was freed names the invitation the new one renews.
        const freed = await memberItemFree(orgId, member.id)
        if (!freed) {
          // #1412: one the cloud may still hold (withdrawn with its revoke owed or unanswered, or never answered) is
          // renewed: the revoke goes first, then the new invitation under the same id. Any other stands.
          const renewed = await renewMemberItem(request, member)
          return renewed ? status(renewed.status, renewed.body) : status(409, MEMBER_INVITED)
        }
        try {
          const answer = await proposeForMember(request, member, freed)
          return status(answer.status, answer.body)
        } catch (e: any) {
          // Two at once: the other request's item stands.
          if (e?.code === 11000) return status(409, MEMBER_INVITED)
          throw e
        }
      }
      // Naming none is the org's default role (FR-27.3) when this admin may give it, else the built-in Member.
      let assignRoleId = body.assignRoleId
      if (!assignRoleId) {
        const fallback = await defaultRoleOf(orgId)
        if (fallback && (await mayAssign(actor, orgId, fallback))) assignRoleId = fallback
      }
      if (!assignRoleId) {
        const member: any = await Role.findOne({ orgId, isBuiltin: true, templateKey: 'member' }, { _id: 1 }).lean().exec()
        if (!member) return status(422, { code: 'no_role', message: 'This organization has no role to invite with.' })
        assignRoleId = String(member._id)
      }
      try {
        await assertAssignable(actor, orgId, assignRoleId)
      } catch (e) {
        if (e instanceof RoleRefusal) return status(e.status, e.body)
        throw e
      }
      // B29: on a linked server an invitation is a proposal to the cloud (an outbox item), never a row of this server.
      if (isLinkedMaster()) {
        const answer = await proposeInvitation({
          orgId, inviter: { id: user.id, iid: user.iid }, targetEmail, maxUses: body.maxUses, assignRoleId, expiresInHours: body.expiresInHours,
        })
        return status(answer.status, answer.body)
      }
      // FR-27 P3-5 (#529): the role alone, by id. Its legacy key (`assignRole`) is no longer written.
      const invite = await inviteDao.createInvite({
        orgId,
        inviterId: user.id,
        targetEmail,
        maxUses: body.maxUses,
        assignRoleId,
        expiresInHours: body.expiresInHours,
      })

      createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'admin', entityType: 'invite', entityId: String(invite._id), entityName: targetEmail || invite.code })

      // #510: an invite that names an address is mailed to it. The admin is told whether it went out,
      // and gets the link either way, to share it themselves.
      const org = targetEmail ? await orgDao.findById(orgId) : null
      const email = org ? await mailInvite(invite, org as any, `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.email || 'LGR') : null

      return { invite: invite.toJSON(), link: inviteUrl(invite.code), ...(email ? { email } : {}) }
    },
    {
      isSignIn: true,
      body: t.Object({
        targetEmail: t.Optional(t.String()),
        maxUses: t.Optional(t.Number()),
        // Declared only to be refused (422 `legacy_role_field`): a schema drops what it does not name.
        assignRole: t.Optional(t.Unknown()),
        assignRoleId: t.Optional(t.String()),
        expiresInHours: t.Optional(t.Number()),
        // B40: a member of the org that a linked server made before B29.
        memberId: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
      }),
    },
  )
  // Admin: revoke invite
  .delete(
    '/org/:orgId/invite/:inviteId',
    async ({ params: { orgId, inviteId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'invites.manage')) return status(403, { message: 'Admin only' })
      // B29: a linked server withdraws its own proposals (its `invite` items); an invitation row is not its to revoke.
      if (isLinkedMaster()) {
        const answer = await withdrawInvitation(orgId, inviteId, { id: user.id, iid: user.iid })
        return answer ? status(answer.status, answer.body) : status(404, { message: 'Invite not found or already revoked' })
      }

      const invite = await inviteDao.revoke(inviteId, orgId)
      if (!invite) return status(404, { message: 'Invite not found or already revoked' })

      createAuditEntry({ orgId, userId: user.id, action: 'revoke', module: 'admin', entityType: 'invite', entityId: inviteId, entityName: invite.code })

      return { invite: invite.toJSON() }
    },
    { isSignIn: true },
  )
