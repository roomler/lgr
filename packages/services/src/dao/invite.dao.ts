import { Invite, type IInvite } from 'db/models'
import { BaseDao, type PaginatedResult } from './base.dao.js'
import { isLinkedMaster } from '../biz/node/link.js'
import { nanoid } from 'nanoid'

/**
 * #1411 (mend 4): the stand-in a backup bundle holds in place of an invitation's code (`backup-bundle.service.ts`
 * `withheldInviteCode`). It is in every copy of the bundle, so it opens nothing: no lookup finds an invitation by it, no
 * list shows it, and a restore gives the row a code of its own (`restore-bounds.ts#restoredInvites`).
 */
export const WITHHELD_INVITE_PREFIX = 'withheld-'
export const isWithheldInviteCode = (code: unknown): boolean => typeof code === 'string' && code.startsWith(WITHHELD_INVITE_PREFIX)

/** A new invitation's code: 21 characters of nanoid's alphabet (126 bits). */
export const newInviteCode = (): string => nanoid(21)

export interface CreateInviteParams {
  orgId: string
  inviterId: string
  targetEmail?: string
  maxUses?: number
  expiresInHours?: number
  assignRoleId?: string
}

class InviteDaoClass extends BaseDao<IInvite> {
  constructor() {
    super(Invite)
  }

  async createInvite(params: CreateInviteParams): Promise<IInvite> {
    const code = newInviteCode()
    const data: Partial<IInvite> = {
      code,
      orgId: params.orgId as any,
      inviterId: params.inviterId as any,
      status: 'active',
      useCount: 0,
      // FR-27 P3-5 (#529): the role by id. FR-27 P3-9: there is no legacy key (`assignRole`) to write.
      ...(params.assignRoleId ? { assignRoleId: params.assignRoleId as any } : {}),
    }

    if (params.targetEmail) {
      // Normalised like an identity's address, so "the invite is for this person" is one comparison.
      data.targetEmail = params.targetEmail.trim().toLowerCase()
      data.maxUses = 1
    } else if (params.maxUses) {
      data.maxUses = params.maxUses
    }

    if (params.expiresInHours) {
      data.expiresAt = new Date(Date.now() + params.expiresInHours * 3600 * 1000)
    }

    return this.create(data)
  }

  /**
   * The one way an invitation is found by its code: its page, the acceptance, a registration and a provider's
   * sign-in all come here. FR-20.42 (B29): a linked master finds none. Its invitations are made and accepted on
   * lgrai.app, so a row it made before it was linked admits nobody, on any of those paths.
   */
  async findByCode(code: string): Promise<IInvite | null> {
    if (isLinkedMaster()) return null
    // #1411 (mend 4): a bundle's stand-in is no code (review 3's probe F: a trusted restore brought one back as the row's).
    if (typeof code !== 'string' || isWithheldInviteCode(code)) return null
    return this.model.findOne({ code }).exec()
  }

  async listByOrg(
    orgId: string,
    page = 0,
    size = 10,
  ): Promise<PaginatedResult<IInvite>> {
    return this.findAll({ orgId } as any, page, size)
  }

  async incrementUseCount(id: string): Promise<IInvite | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: id,
          status: 'active',
          $or: [
            { maxUses: null },
            { maxUses: { $exists: false } },
            { $expr: { $lt: ['$useCount', '$maxUses'] } },
          ],
        },
        { $inc: { useCount: 1 } },
        { new: true },
      )
      .exec()
      .then(async (invite) => {
        if (invite && invite.maxUses && invite.useCount >= invite.maxUses) {
          invite.status = 'exhausted'
          await invite.save()
        }
        return invite
      })
  }

  /**
   * Give back a use that `incrementUseCount` claimed for a sign-up which then failed (a taken
   * username, a lost race on the address). The use is claimed first so two simultaneous sign-ups
   * cannot share a single-use invite; this keeps a failure from burning it. A revoked invite stays
   * revoked: only `exhausted` reopens.
   */
  async releaseUse(id: string): Promise<void> {
    await this.model.updateOne({ _id: id, useCount: { $gt: 0 } }, { $inc: { useCount: -1 } }).exec()
    await this.model
      .updateOne({ _id: id, status: 'exhausted', $expr: { $lt: ['$useCount', '$maxUses'] } }, { $set: { status: 'active' } })
      .exec()
  }

  async revoke(id: string, orgId: string): Promise<IInvite | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, orgId, status: 'active' },
        { $set: { status: 'revoked' } },
        { new: true },
      )
      .exec()
  }

  validate(invite: IInvite): { valid: boolean; reason?: string } {
    if (invite.status !== 'active') {
      return { valid: false, reason: `Invite is ${invite.status}` }
    }
    if (invite.expiresAt && new Date() > invite.expiresAt) {
      return { valid: false, reason: 'Invite has expired' }
    }
    if (invite.maxUses && invite.useCount >= invite.maxUses) {
      return { valid: false, reason: 'Invite has been fully used' }
    }
    return { valid: true }
  }
}

export const inviteDao = new InviteDaoClass()
