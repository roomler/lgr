import { randomBytes } from 'crypto'
import { Code, type ICode } from 'db/models'

/**
 * #1411: wrong codes tried against one membership's activation link before the link is spent. A code is 256 bits, so
 * this is not what stops a guess (the size does, and the route's throttle); it stops a link being tried at leisure.
 */
export const ACTIVATION_MISSES_MAX = 5

class CodeDaoClass {
  /**
   * `email`: the address the link is mailed to (B40, mend 4): opening it proves the person's address only while it is still this one.
   * #1411: the code is 256 bits (43 characters of base64url), as a person's activation link and a reset link are. It
   * only ever rides in a mailed link (`auth.service.ts#activationUrl`): nobody types it. It was `nanoid(7)`.
   */
  async createActivationCode(userId: string, orgId: string, ttlMinutes: number, email?: string): Promise<{ code: ICode; token: string }> {
    await Code.deleteMany({ userId, type: 'user_activation' }).exec()
    const token = randomBytes(32).toString('base64url')
    const validTo = new Date(Date.now() + ttlMinutes * 60 * 1000)
    const code = await Code.create({ userId, orgId, token, type: 'user_activation', validTo, ...(email ? { email: email.trim().toLowerCase() } : {}) })
    return { code, token }
  }

  async findActivationCode(userId: string, token: string): Promise<ICode | null> {
    return Code.findOne({
      userId,
      token,
      type: 'user_activation',
      validTo: { $gt: new Date() },
    }).exec()
  }

  /**
   * #1411: a wrong code was tried against this membership's link. Counted on the link that is open, and at
   * {@link ACTIVATION_MISSES_MAX} the link is spent: the person asks for a new one.
   */
  async recordMiss(userId: string): Promise<void> {
    const row = await Code.findOneAndUpdate(
      { userId, type: 'user_activation', validTo: { $gt: new Date() } },
      { $inc: { misses: 1 } },
      { new: true },
    ).exec()
    if (row && (row.misses ?? 0) >= ACTIVATION_MISSES_MAX) await Code.deleteOne({ _id: row._id }).exec()
  }

  async deleteForUser(userId: string): Promise<void> {
    await Code.deleteMany({ userId, type: 'user_activation' }).exec()
  }
}

export const codeDao = new CodeDaoClass()
