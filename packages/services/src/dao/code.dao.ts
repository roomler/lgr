import { createHash, randomBytes } from 'crypto'
import { Code, type ICode } from 'db/models'

/** #1411: a membership's activation code is 256 bits, 43 characters of base64url. Any other length is a bad link. */
export const ACTIVATION_CODE_LENGTH = 43

/**
 * #1411 (mend 3): what is stored of a code, and what a code is looked up by: its SHA-256 (hex), never the code, as a
 * reset link's (`AuthToken.tokenHash`). A code of 256 bits needs no key or salt: nothing guesses it from its hash.
 */
export function hashActivationCode(code: string): string {
  return createHash('sha256').update(code).digest('hex')
}

class CodeDaoClass {
  /**
   * `email`: the address the link is mailed to (B40, mend 4): opening it proves the person's address only while it is still this one.
   * #1411: the code is 256 bits (43 characters of base64url), as a person's activation link and a reset link are. It
   * only ever rides in a mailed link (`auth.service.ts#activationUrl`): nobody types it. It was `nanoid(7)`.
   * #1411 (mend 3): only its hash is stored; the code is answered to the caller, which mails it, and kept nowhere else.
   */
  async createActivationCode(userId: string, orgId: string, ttlMinutes: number, email?: string): Promise<{ code: ICode; token: string }> {
    await Code.deleteMany({ userId, type: 'user_activation' }).exec()
    const token = randomBytes(32).toString('base64url')
    const validTo = new Date(Date.now() + ttlMinutes * 60 * 1000)
    const code = await Code.create({
      userId, orgId, tokenHash: hashActivationCode(token), type: 'user_activation', validTo,
      ...(email ? { email: email.trim().toLowerCase() } : {}),
    })
    return { code, token }
  }

  /**
   * The open link with this code, or null. #1411 (mend 3): a code of any other length than a mailed one (a link mailed
   * before #1411 carried 7 characters) is no link at all, and is never looked up.
   */
  async findActivationCode(userId: string, token: string): Promise<ICode | null> {
    if (typeof token !== 'string' || token.length !== ACTIVATION_CODE_LENGTH) return null
    return Code.findOne({
      userId,
      tokenHash: hashActivationCode(token),
      type: 'user_activation',
      validTo: { $gt: new Date() },
    }).exec()
  }

  async deleteForUser(userId: string): Promise<void> {
    await Code.deleteMany({ userId, type: 'user_activation' }).exec()
  }
}

export const codeDao = new CodeDaoClass()
