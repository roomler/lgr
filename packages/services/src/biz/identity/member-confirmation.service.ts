import { createHmac, randomInt, timingSafeEqual } from 'crypto'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuthToken, Invite, type IIdentity, type IInvite, type IOrg } from 'db/models'
import { logger } from '../../logger/logger.js'
import { inviteDao } from '../../dao/invite.dao.js'
import { sendEmail } from '../email.service.js'
import { IdentityError } from './identity.service.js'
import { normalizeEmail } from './email.js'
import { assertNotMember, homeServerTakesJoins, type MemberProof } from './member-join.service.js'

/**
 * FR-20 B40, mend 4: whoever accepts a member's invitation (`existingMember`: its `proposalId` IS a membership the
 * org's server holds) TAKES that membership, its role and its operator code, and the server deletes the local person
 * it named. So possession of the invited mailbox is proven AT THE MOMENT OF ACCEPTANCE, never read from a stored flag:
 * the acceptance mails a fresh one-time code to the invitation's address (`targetEmail`, the address the server sent),
 * and the join is recorded only when that code comes back (`account.service.ts#confirmJoinByInvite`). A leaked
 * invitation code, an account at the member's address that an inviter made, or an address once proven and no longer
 * the person's: none of them reads the member's mailbox now.
 *
 * The code (an `AuthToken` of purpose `member_confirmation`, only its HMAC stored, keyed by the server's secret: mend 5,
 * a database read alone, a backup say, cannot test a guess of 40 bits):
 * - lasts 15 minutes and is used once (a conditional update on `usedAt: null`, in the transaction of its record, #1412);
 * - takes at most five tries, counted before the comparison, and only the newest code of the invitation is tried at all
 *   (mend 5: its `seq` is the invitation's `confirmationSeq`, which each mail moves, so two acceptances at once never
 *   leave two codes open);
 * - is bound to the invitation (`inviteId`, and the membership it named then, `proposalId`), to the accepting person
 *   (`identityId`) and to the address it was mailed to (`email`), which must still be the person's and the
 *   invitation's when it comes back. The invitation must still wait unused, unexpired and unrevoked. Anything else
 *   voids it (`confirmation_spent`), and a change of the person's address ends it outright (`address-tokens.ts`).
 * - is in no answer and no log, the mail log included (`log: false`, mend 5): it exists in the mail alone.
 * At most three are mailed for one invitation in 15 minutes (`confirmation_limit`), so that the member's mailbox is not
 * flooded and the tries do not multiply. Mend 5: counted by ONE conditional update of the invitation
 * (`confirmationsMailedAt`), which concurrent acceptances cannot all pass.
 *
 * #1411 (mend 3): the same code proves the address for ANY invitation pinned to it (`targetEmail`) that a person whose
 * address nothing proved yet accepts (`mailAddressConfirmation`, `account.service.ts#joinOrgByInvite`): an account at an
 * address is not proof that its holder reads that mailbox ("Add user" makes one at any address, and an admin or the
 * person can then set its password and change its address). Such a code is bound to the invitation and the address as a
 * member's is, with no membership (`proposalId` absent), and its confirmation proves the address
 * (`identity.service.ts#provenByMail`) before the invitation is accepted.
 */

export const CONFIRMATION_TTL_MS = 15 * 60_000
export const CONFIRMATION_TRIES = 5
export const CONFIRMATIONS_PER_WINDOW = 3
/** 32 letters and digits that are never read as one another (no 0/O, 1/I): 8 of them, 40 bits. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const CODE_LENGTH = 8

/**
 * What the acceptance of a member's invitation answers: a code went to the invited address, nothing is recorded yet.
 * #1411 (mend 3): `confirms` says what the code proves: the person takes a `member`ship the org's server holds, or the
 * `address` an invitation is pinned to is theirs (the page says which).
 */
export interface ConfirmationMailed {
  joined: 'confirm'
  org: IOrg
  expiresAt: Date
  confirms: 'member' | 'address'
}

/** A fresh code of {@link CODE_LENGTH} letters and digits; #1426's change of address mails one too. */
export function newCode(): string {
  let code = ''
  for (let n = 0; n < CODE_LENGTH; n++) code += ALPHABET[randomInt(ALPHABET.length)]
  return code
}

/** What the person typed, as a code: upper case, without spaces or dashes (the mail shows it as `ABCD-EFGH`). */
export function readCode(input: unknown): string {
  return String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** The key of the codes' HMAC, derived from the server's own secret under a label of its own (as `tunnel/hop.ts`). */
let codeKey: Buffer | undefined
const keyOfCodes = () => (codeKey ??= createHmac('sha256', config.jwt.secret).update('lgr-member-confirmation/1').digest())

/** Keyed by the server's secret, and salted by the token's own id, so that one hash says nothing about another row's code. */
const hashOf = (id: unknown, code: string) => createHmac('sha256', keyOfCodes()).update(`${String(id)}:${code}`).digest('hex')

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * The acceptance of a member's invitation, once `joinOrgByInvite` checked the invitation, that it names the person's
 * address, and the person's own credential: the org's server can take a join (`home_unavailable`), the person is not a
 * member already, and then a fresh code is mailed to the invitation's address. Nothing of the invitation is written.
 */
export async function mailMemberConfirmation(
  identity: Pick<IIdentity, '_id' | 'email'>,
  invite: Pick<IInvite, '_id' | 'targetEmail' | 'proposalId'>,
  org: IOrg,
  now = new Date(),
): Promise<ConfirmationMailed> {
  if (!(await homeServerTakesJoins(org._id))) throw new IdentityError('home_unavailable')
  if (!invite.proposalId) throw new IdentityError('invite_invalid')
  return mailConfirmation(identity, invite, org, now, 'member')
}

/**
 * #1411 (mend 3): the acceptance of an invitation pinned to an address (`targetEmail`) by a person whose address nothing
 * proved yet, once `joinOrgByInvite` checked the invitation and that it names the person's address: a fresh code goes to
 * that address, and nothing of the invitation is used. The person gives it back with the password they choose
 * (`account.service.ts#confirmJoinByInvite`), which proves the address and only then accepts the invitation.
 */
export async function mailAddressConfirmation(
  identity: Pick<IIdentity, '_id' | 'email'>,
  invite: Pick<IInvite, '_id' | 'targetEmail' | 'proposalId' | 'origin'>,
  org: IOrg,
  now = new Date(),
): Promise<ConfirmationMailed> {
  if (invite.origin === 'node' && !(await homeServerTakesJoins(org._id))) throw new IdentityError('home_unavailable')
  return mailConfirmation(identity, invite, org, now, 'address')
}

async function mailConfirmation(
  identity: Pick<IIdentity, '_id' | 'email'>,
  invite: Pick<IInvite, '_id' | 'targetEmail' | 'proposalId'>,
  org: IOrg,
  now: Date,
  confirms: ConfirmationMailed['confirms'],
): Promise<ConfirmationMailed> {
  await assertNotMember(identity, org._id)
  const address = normalizeEmail(invite.targetEmail ?? '')
  // The code goes to the address the invitation names, and that is the person's (checked before): never another.
  if (!address || address !== normalizeEmail(identity.email)) throw new IdentityError('invite_for_other_email')

  // Mend 5: the mail limit and the newest code, in ONE conditional update of the invitation: it passes only while fewer
  // than three went in the last 15 minutes, records this one and moves the sequence, so that concurrent acceptances
  // can neither pass the limit together nor leave two codes open.
  const since = new Date(now.getTime() - CONFIRMATION_TTL_MS)
  const counted: any = await Invite.findOneAndUpdate(
    {
      _id: invite._id,
      $expr: { $lt: [{ $size: { $filter: { input: { $ifNull: ['$confirmationsMailedAt', []] }, cond: { $gt: ['$$this', since] } } } }, CONFIRMATIONS_PER_WINDOW] },
    },
    { $push: { confirmationsMailedAt: { $each: [now], $slice: -CONFIRMATIONS_PER_WINDOW } }, $inc: { confirmationSeq: 1 } },
    { new: true, projection: { confirmationSeq: 1 } },
  ).lean().exec()
  if (!counted) throw new IdentityError('confirmation_limit')
  const seq: number = counted.confirmationSeq

  const mine = { purpose: 'member_confirmation' as const, identityId: identity._id, inviteId: invite._id }
  const _id = new mongoose.Types.ObjectId()
  const code = newCode()
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS)
  await AuthToken.create({
    _id, ...mine, tokenHash: hashOf(_id, code), expiresAt, email: address, attempts: 0, seq,
    // A member's code is bound to the membership its invitation names; an address's (#1411 mend 3) to none.
    ...(confirms === 'member' ? { proposalId: invite.proposalId } : {}),
  })
  // Only the newest code works (the redemption tries only the invitation's `confirmationSeq`): the earlier ones of this
  // invitation end, whoever asked for them, and this one too when a newer one was counted meanwhile.
  await AuthToken.updateMany({ purpose: 'member_confirmation', inviteId: invite._id, usedAt: null, seq: { $not: { $gte: seq } } }, { $set: { usedAt: now } }).exec()
  const newest: any = await Invite.findById(invite._id, { confirmationSeq: 1 }).lean().exec()
  if (newest?.confirmationSeq !== seq) {
    // A newer acceptance (the person's second click) counted after this one: its code is the one that goes.
    await AuthToken.updateOne({ _id, usedAt: null }, { $set: { usedAt: now } }).exec()
    return { joined: 'confirm', org, expiresAt, confirms }
  }

  const text = { ...CONFIRMATION_EMAIL[localeOfOrg(org)], ...(confirms === 'address' ? ADDRESS_EMAIL[localeOfOrg(org)] : {}) }
  const shown = `${code.slice(0, 4)}-${code.slice(4)}`
  const sent = await sendEmail({
    to: address,
    subject: text.subject.replace('{org}', String(org.name ?? '')),
    // Mend 5: the code is in no log, the mail log included.
    log: false,
    html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<p>${esc(text.intro.replace('{org}', String(org.name ?? '')).replace('{email}', address))}</p>
<p style="margin: 24px 0; font-size: 28px; font-weight: bold; letter-spacing: 4px; font-family: monospace;">${shown}</p>
<p>${esc(text.expires)}</p>
<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>
</div>`,
  }).catch((err: unknown) => {
    logger.warn({ err: String((err as Error)?.message ?? err), inviteId: String(invite._id) }, 'Failed to send a member invitation\'s confirmation code')
    return null
  })
  if (!sent?.ok) {
    // It can never come back: it ends now, and the person is told to try again.
    await AuthToken.updateOne({ _id, usedAt: null }, { $set: { usedAt: now } }).exec()
    throw new IdentityError('confirmation_not_sent')
  }
  return { joined: 'confirm', org, expiresAt, confirms }
}

/**
 * The code came back. One try is counted first (never past five), then the code is compared, then its bounds are read
 * again: the address it went to is still the person's and the invitation's, the invitation still names the membership
 * it named (a member's invitation; an address's code, #1411 mend 3, names none, and redeems no member's invitation) and
 * still waits (`inviteDao.validate`). It is used later, by the one update that passes on `usedAt: null`, in the
 * transaction that records what it proves (#1412: `acceptNodeInvite`, or the address's proof), never here: a credential
 * that changes at that moment no longer burns it. Answers the proof that transaction records, whose own conditional
 * update checks the invitation's state once more.
 */
export async function redeemMemberConfirmation(
  identity: Pick<IIdentity, '_id' | 'email'>,
  invite: IInvite,
  given: unknown,
  now = new Date(),
): Promise<MemberProof> {
  // Only the invitation's newest code (mend 5): an older one, open or not, is never the one tried.
  const mine = {
    purpose: 'member_confirmation' as const, identityId: identity._id, inviteId: invite._id, usedAt: null, expiresAt: { $gt: now },
    seq: invite.confirmationSeq ?? -1,
  }
  const token = await AuthToken.findOneAndUpdate({ ...mine, attempts: { $lt: CONFIRMATION_TRIES } }, { $inc: { attempts: 1 } }, { new: true }).exec()
  if (!token) {
    const triedOut = await AuthToken.exists({ ...mine, attempts: { $gte: CONFIRMATION_TRIES } }).exec()
    throw new IdentityError(triedOut ? 'confirmation_attempts' : 'confirmation_spent')
  }
  const code = readCode(given)
  if (code.length !== CODE_LENGTH || !sameHash(token.tokenHash, hashOf(token._id, code))) {
    throw new IdentityError((token.attempts ?? 0) >= CONFIRMATION_TRIES ? 'confirmation_attempts' : 'confirmation_wrong')
  }
  const address = normalizeEmail(invite.targetEmail ?? '')
  const named = invite.existingMember === true
    ? !!invite.proposalId && String(invite.proposalId) === String(token.proposalId)
    : !token.proposalId
  const bound = !!token.email
    && token.email === address
    && token.email === normalizeEmail(identity.email)
    && named
    && inviteDao.validate(invite).valid
  if (!bound) {
    await AuthToken.updateOne({ _id: token._id, usedAt: null }, { $set: { usedAt: now } }).exec()
    throw new IdentityError('confirmation_spent')
  }
  // #1412: the code is NOT used here: the transaction that records what it proves uses it (`member-join.service.ts#spendProof`),
  // so a record that gives way (a credential changed at that moment) leaves it open for the next try.
  return { proposalId: invite.proposalId, targetEmail: invite.targetEmail!, at: now, tokenId: token._id }
}

// ── The mail ────────────────────────────────────────────────────────────────────────────────

type Locale = 'en' | 'bg' | 'de' | 'mk'

/** The organisation's language, else English: the invitation is that organisation's. */
function localeOfOrg(org: IOrg): Locale {
  const locale = org.settings?.locale
  return locale && locale in CONFIRMATION_EMAIL ? (locale as Locale) : 'en'
}

const CONFIRMATION_EMAIL: Record<Locale, { subject: string; intro: string; expires: string; ignore: string }> = {
  en: {
    subject: 'Your code to join {org} on LGR',
    intro: 'Someone signed in to LGR as {email} is accepting the invitation to {org}, which gives them the membership you hold there. To confirm that it is you, enter this code on the invitation page:',
    expires: 'The code works once, for 15 minutes.',
    ignore: 'If this was not you, do not share the code: without it nobody takes your membership. Tell the administrator of the organization.',
  },
  bg: {
    subject: 'Вашият код за присъединяване към {org} в LGR',
    intro: 'Някой, влязъл в LGR като {email}, приема поканата за {org}, която му дава членството, което имате там. За да потвърдите, че сте вие, въведете този код на страницата на поканата:',
    expires: 'Кодът работи веднъж, в рамките на 15 минути.',
    ignore: 'Ако това не сте вие, не споделяйте кода: без него никой не може да вземе членството ви. Уведомете администратора на организацията.',
  },
  de: {
    subject: 'Ihr Code für den Beitritt zu {org} in LGR',
    intro: 'Jemand, der in LGR als {email} angemeldet ist, nimmt die Einladung zu {org} an, die ihm Ihre dortige Mitgliedschaft gibt. Um zu bestätigen, dass Sie es sind, geben Sie diesen Code auf der Einladungsseite ein:',
    expires: 'Der Code funktioniert einmal, 15 Minuten lang.',
    ignore: 'Wenn Sie das nicht waren, geben Sie den Code nicht weiter: Ohne ihn übernimmt niemand Ihre Mitgliedschaft. Informieren Sie den Administrator der Organisation.',
  },
  mk: {
    subject: 'Вашиот код за приклучување кон {org} во LGR',
    intro: 'Некој што е најавен во LGR како {email} ја прифаќа поканата за {org}, која му го дава членството што го имате таму. За да потврдите дека сте вие, внесете го овој код на страницата на поканата:',
    expires: 'Кодот работи еднаш, 15 минути.',
    ignore: 'Ако ова не сте вие, не го споделувајте кодот: без него никој не го презема вашето членство. Известете го администраторот на организацијата.',
  },
}

/** #1411 (mend 3): what an address's code says instead (the rest is a member's: the code, how long it works). */
const ADDRESS_EMAIL: Record<Locale, { subject: string; intro: string; ignore: string }> = {
  en: {
    subject: 'Your code to join {org} on LGR',
    intro: 'Someone signed in to LGR as {email} is accepting the invitation to {org} that was sent to this address. To confirm that the address is yours, enter this code on the invitation page:',
    ignore: 'If this was not you, do not share the code: without it nobody accepts an invitation sent to your address. Tell the administrator of the organization.',
  },
  bg: {
    subject: 'Вашият код за присъединяване към {org} в LGR',
    intro: 'Някой, влязъл в LGR като {email}, приема поканата за {org}, изпратена на този адрес. За да потвърдите, че адресът е ваш, въведете този код на страницата на поканата:',
    ignore: 'Ако това не сте вие, не споделяйте кода: без него никой не може да приеме покана, изпратена на вашия адрес. Уведомете администратора на организацията.',
  },
  de: {
    subject: 'Ihr Code für den Beitritt zu {org} in LGR',
    intro: 'Jemand, der in LGR als {email} angemeldet ist, nimmt die Einladung zu {org} an, die an diese Adresse gesendet wurde. Um zu bestätigen, dass die Adresse Ihnen gehört, geben Sie diesen Code auf der Einladungsseite ein:',
    ignore: 'Wenn Sie das nicht waren, geben Sie den Code nicht weiter: Ohne ihn nimmt niemand eine an Ihre Adresse gesendete Einladung an. Informieren Sie den Administrator der Organisation.',
  },
  mk: {
    subject: 'Вашиот код за приклучување кон {org} во LGR',
    intro: 'Некој што е најавен во LGR како {email} ја прифаќа поканата за {org} испратена на оваа адреса. За да потврдите дека адресата е ваша, внесете го овој код на страницата на поканата:',
    ignore: 'Ако ова не сте вие, не го споделувајте кодот: без него никој не прифаќа покана испратена на вашата адреса. Известете го администраторот на организацијата.',
  },
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
