import { createHmac, timingSafeEqual } from 'crypto'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { homeScope } from 'db/home/home'
import { AuthToken, Identity, User } from 'db/models'
import { logger } from '../../logger/logger.js'
import { sendEmail } from '../email.service.js'
import { isLinkedMaster } from '../node/link.js'
import { inTransaction } from '../transaction.js'
import { emailChangeRetryAfterSeconds, recordEmailChange } from '../login-throttle.service.js'
import { IdentityError, addressTurns, emailInUse } from './identity.service.js'
import { normalizeEmail } from './email.js'
import { forgetIdentity, verifyPassword } from './session.service.js'
import { CODE_LENGTH, newCode, readCode } from './member-confirmation.service.js'
import { PASSWORD_MIN, localeOf, type Locale } from './account.service.js'

/**
 * #1426: **a person changes their own address by a code mailed to the NEW address.** #1411 (mend 5) gave a proven
 * address's credentials to its person, which left nobody able to change it: the users form refused it to every
 * administrator, the person's own included, and `PUT /auth/profile` takes only the name.
 *
 * 1. `POST /auth/email { email, currentPassword }` ({@link requestAddressChange}): the session's person proves their
 *    password (a session alone never changes what recovers the account; wrong ones count against the sign-in
 *    throttle, as a password change's do), and a code goes to the new address. Limited per person, per new address and
 *    person, and per client (`login-throttle.service.ts#emailChangeKeys`). ⚠ An address that is someone else's is
 *    answered EXACTLY as a free one, at the request and at every wrong code after it (#1430 F2: its token is written
 *    open, under the hash of a code nobody is ever mailed); its mail says it is taken, and holds no code.
 * 2. `POST /auth/email/confirm { code, oldCode, newPassword }` ({@link confirmAddressChange}): the code is tried as
 *    B40's is (15 minutes, used once, five tries, only the newest, bound to the person, the address it went to, the
 *    address the person held when they asked, and #1430 F3 the person's version when they asked, `tv`: a version, not a
 *    session, so another session at that version confirms too, and a move of the version ends it), then in ONE
 *    transaction the address changes and its proof follows, by the two turns every change and every proof go through
 *    (`identity.service.ts#addressTurns`): `change`, then `mail` (the password chosen here becomes the account's only
 *    one, the address is proven, and every provider link, session, on-prem credential and open link ends).
 * 3. ⚠ #1430 (mend 1, F4): **a stolen password does not move the address.** A second code goes to the CURRENT address
 *    with the request ("someone asked to move your account to …; if this was not you, reset your password", and a reset
 *    then ends the request), and the confirmation needs both. ⚠ Mend 2 (B1, B2): so the current address must be proven,
 *    and the password the person's own, before anything is mailed: an unproven address (81 of production's 94 people)
 *    is refused `confirm_current_address` (the account page offers the reset link to it, which proves it and makes the
 *    password theirs), a password an administrator or a legacy import set `own_password_required`. With the new
 *    address's code alone, a thief who knew such a password moved the account to their mailbox for good, and the
 *    administrator who set it could too. The users form still changes an unproven address of someone else's. ⚠ The
 *    known limit: a proven person who lost their old mailbox cannot move their address themselves; an LGR operator does.
 * 4. Every session ends but the one that confirms: the route gives this browser a fresh session and refresh token, as
 *    a password change does. The OLD address is told (`NOTICE_EMAIL`, no undo link).
 *
 * On a linked master both steps are refused (`edit_on_lgrai`): the person is lgrai.app's. The codes are operational
 * one-time credentials: only their HMACs are stored (`AuthToken`, global: in no bundle), in no answer and no log.
 */

export const ADDRESS_CHANGE_TTL_MS = 15 * 60_000
/** #1430 mend 3 (F-2): the contact the notice and the account page name (the server package's maintainer address too). */
export const LGR_SUPPORT = 'support@lgrai.app'
/** F-4: `confirm_current_address`'s words for a person who works in two or more orgs. */
const CONFIRM_CURRENT_SHARED = `Confirm your current address first (we send a link to it from your account page), or write to ${LGR_SUPPORT} to change it.`
export const ADDRESS_CHANGE_TRIES = 5

/** What a request answers, for a free address and a taken one alike. */
export interface AddressChangeMailed {
  sentTo: string
  expiresAt: Date
  /** F4: the current address (always proven, mend 2) got a code of its own, which the confirmation needs too. */
  alsoSentTo: string
}

/** The session that asks or confirms (#1430 F3), and where it asks from (F5). */
export interface AddressChangeSession {
  /** The session's `tv`. A session without one asks and confirms nothing: it is never read as version 0. */
  tv: unknown
  ip?: string
}

/** The key of the codes' HMAC, derived from the server's own secret under a label of its own. */
let codeKey: Buffer | undefined
const keyOfCodes = () => (codeKey ??= createHmac('sha256', config.jwt.secret).update('lgr-email-change/1').digest())
const hashOf = (id: unknown, code: string) => createHmac('sha256', keyOfCodes()).update(`${String(id)}:${code}`).digest('hex')
/** The old address's code, hashed apart: neither code passes for the other. */
const oldHashOf = (id: unknown, code: string) => hashOf(`${String(id)}:old`, code)

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Whether the session is the person's current one: its `tv` a number, and theirs. */
const currentSession = (tv: unknown, tokenVersion: number | undefined) => typeof tv === 'number' && tv === (tokenVersion ?? 0)

/**
 * The signed-in person asks to move their account to `newEmail`. Refused: on a linked master (`edit_on_lgrai`), without
 * a password (`no_password`: a person who signs in only with a provider sets one first, by the mailed link), while the
 * current address is unproven (`confirm_current_address`) or the password is not their own (`own_password_required`;
 * #1430 mend 2), with a wrong password (`wrong_password`, which the route counts), from a session that is not the
 * person's current one (`session_ended`), for their own address (`email_same`) and past the limit
 * (`email_change_limit`). Otherwise the newest code goes to the new address and another to the current one, and every
 * earlier request of theirs ends.
 */
export async function requestAddressChange(
  identityId: unknown,
  newEmail: string,
  currentPassword: string,
  asking: AddressChangeSession,
  now = new Date(),
): Promise<AddressChangeMailed> {
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  const person = await Identity.findById(identityId).select('+password').exec()
  if (!person || !person.isActive) throw new IdentityError('wrong_password')
  if (!person.password) throw new IdentityError('no_password')
  // #1430 mend 2 (B1, B2): only a proven address, and a password of the person's own, ask. Asked before the password:
  // the answer tells the session's holder nothing the account page does not show them.
  if (person.emailVerified !== true) {
    // #1430 mend 3 (F-4): who changes it for them: their org's administrator while they work in one org; LGR support
    // once they work in two or more (an administrator of one is refused `identity_shared`). The count is their own.
    const orgs = (await User.distinct('orgId', { identityId: person._id, isActive: true }).exec()).length
    throw new IdentityError('confirm_current_address', orgs > 1 ? CONFIRM_CURRENT_SHARED : undefined, { orgs })
  }
  if (person.passwordSetBy !== 'self') throw new IdentityError('own_password_required')
  if (!(await verifyPassword(currentPassword, person.password))) throw new IdentityError('wrong_password')
  if (!currentSession(asking.tv, person.tokenVersion)) throw new IdentityError('session_ended')
  const address = normalizeEmail(newEmail)
  if (!EMAIL_SHAPE.test(address)) throw new IdentityError('email_invalid')
  if (address === person.email) throw new IdentityError('email_same')

  const id = String(person._id)
  // A throttle that cannot be read fails OPEN, as the sign-in's does.
  const retryAfter = await emailChangeRetryAfterSeconds(id, address, asking.ip).catch(err => {
    logger.warn({ err }, 'Address change throttle read failed')
    return 0
  })
  if (retryAfter > 0) throw new IdentityError('email_change_limit')
  await recordEmailChange(id, address, asking.ip).catch(err => logger.warn({ err }, 'Address change throttle write failed'))

  // ⚠ No enumeration (#1430 F2): a taken address costs the same work as a free one, and every answer after it is the
  // same too. Its token is written OPEN, as a free one's, under the hash of a code that is never mailed (drawn here and
  // dropped), so a wrong code is counted and refused exactly as for a free address; its mail says the address is taken.
  const taken = await emailInUse(address, { identityId: person._id })
  const _id = new mongoose.Types.ObjectId()
  const code = newCode()
  const hashed = taken ? newCode() : code
  // F4: the current address (proven: above) gets a code of its own; the confirmation needs it too.
  const oldCode = newCode()
  const expiresAt = new Date(now.getTime() + ADDRESS_CHANGE_TTL_MS)
  await AuthToken.updateMany({ purpose: 'email_change', identityId: person._id, usedAt: null }, { $set: { usedAt: now } }).exec()
  await AuthToken.create({
    _id, purpose: 'email_change', identityId: person._id, tokenHash: hashOf(_id, hashed), expiresAt,
    email: address, fromEmail: person.email, tv: asking.tv, attempts: 0, usedAt: null, oldCodeHash: oldHashOf(_id, oldCode),
  })

  const locale = await localeOf(person)
  const mails = [{
    to: address,
    subject: (taken ? TAKEN_EMAIL : CODE_EMAIL)[locale].subject,
    html: taken ? takenMail(locale, person.email, address) : codeMail(locale, person.email, address, code),
  }, { to: person.email, subject: OLD_EMAIL[locale].subject, html: oldMail(locale, person.email, address, oldCode) }]
  for (const mail of mails) {
    // The codes are in no log, the mail log included; a taken address's mail is kept out the same way.
    const sent = await sendEmail({ ...mail, log: false }).catch((err: unknown) => {
      logger.warn({ err: String((err as Error)?.message ?? err), identityId: id }, 'Failed to send an address change code')
      return null
    })
    if (!sent?.ok) {
      await AuthToken.updateOne({ _id, usedAt: null }, { $set: { usedAt: now } }).exec()
      throw new IdentityError('confirmation_not_sent')
    }
  }
  return { sentTo: address, expiresAt, alsoSentTo: person.email }
}

/** What a confirmation brings beside the new address's code. */
export interface AddressChangeProof extends AddressChangeSession {
  /** F4: the code mailed to the current address. A token without its hash (asked before mend 2) moves nothing. */
  oldCode?: unknown
}

/**
 * The codes came back, with the password the new mailbox's reader chooses. One try is counted first (never past five),
 * then both codes are compared, then the bounds: the person still holds the address they asked from, proven, with a
 * password of their own, and the confirming session, the asking one and the person are at one version (`tv`: ⚠ the
 * VERSION, not the session: another session of the person's at that version confirms too, and nothing short of a move
 * of the version tells two of them apart). Then, in one transaction (where the address, its proof, the password's
 * setter and the version are read again), the code is used and the address turns (`change`, then `mail`; see the
 * module's note). Answers the person as the turn left them, and mails the old address the notice.
 */
export async function confirmAddressChange(identityId: unknown, given: unknown, newPassword: unknown, proof: AddressChangeProof, now = new Date()) {
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  // Checked before a try of the code is spent.
  if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN || newPassword.length > 256) {
    throw new IdentityError('confirmation_password')
  }
  if (typeof proof.tv !== 'number') throw new IdentityError('session_ended')
  const mine = { purpose: 'email_change' as const, identityId, usedAt: null, expiresAt: { $gt: now } }
  const token = await AuthToken.findOneAndUpdate({ ...mine, attempts: { $lt: ADDRESS_CHANGE_TRIES } }, { $inc: { attempts: 1 } }, { new: true }).exec()
  if (!token) {
    const triedOut = await AuthToken.exists({ ...mine, attempts: { $gte: ADDRESS_CHANGE_TRIES } }).exec()
    throw new IdentityError(triedOut ? 'confirmation_attempts' : 'confirmation_spent')
  }
  const code = readCode(given)
  const old = readCode(proof.oldCode)
  const newMatches = code.length === CODE_LENGTH && sameHash(token.tokenHash, hashOf(token._id, code))
  const oldMatches = !!token.oldCodeHash && (old.length === CODE_LENGTH && sameHash(token.oldCodeHash, oldHashOf(token._id, old)))
  if (!newMatches || !oldMatches) {
    throw new IdentityError((token.attempts ?? 0) >= ADDRESS_CHANGE_TRIES ? 'confirmation_attempts' : 'confirmation_wrong')
  }
  const spend = () => AuthToken.updateOne({ _id: token._id, usedAt: null }, { $set: { usedAt: now } }).exec()
  const person: any = await Identity.findById(identityId, { email: 1, tokenVersion: 1, emailVerified: 1, passwordSetBy: 1 }).lean().exec()
  const to = token.email
  const from = token.fromEmail
  // F3: the session that asked, the one that confirms and the person are at one version: a session a password change,
  // a reset or a turn of the address ended (another pod's minute of cache still honours it) confirms nothing. Mend 2:
  // the address still proven and the password still the person's own, as the request asked.
  const tv = token.tv
  const asAsked = !!person && person.email === from && person.emailVerified === true && person.passwordSetBy === 'self'
  if (!person || !to || !from || !asAsked || typeof tv !== 'number' || proof.tv !== tv || !currentSession(tv, person.tokenVersion)) {
    await spend()
    throw new IdentityError('confirmation_spent')
  }
  // Taken meanwhile (another person, or a membership the migration has not linked yet): the address is not theirs to take.
  if (await emailInUse(to, { identityId })) {
    await spend()
    throw new IdentityError('email_taken')
  }
  const passwordHash = await Bun.password.hash(newPassword)
  try {
    await inTransaction(async session => {
      const used = await AuthToken.findOneAndUpdate({ _id: token._id, usedAt: null }, { $set: { usedAt: now } }, { session }).exec()
      if (!used) throw new IdentityError('confirmation_spent')
      // The address, its proof, the password's setter and the version, read again in the write: a reset or a turn that
      // landed since gives way to nothing.
      const version = tv === 0 ? { $in: [0, null] } : tv
      const moved = await Identity.updateOne(
        { _id: identityId, email: from, emailVerified: true, passwordSetBy: 'self', tokenVersion: version },
        { $set: { email: to } },
        { session },
      ).exec()
      if (!moved.matchedCount) throw new IdentityError('confirmation_spent')
      // The change: the address is the new one and unproven; every provider link, session and open link or code ends.
      await addressTurns(identityId, { kind: 'change', address: to, sessions: 'end' }, session, now)
      // Its proof: the new mailbox's reader, with the password chosen here, which becomes the account's only one.
      if (!(await addressTurns(identityId, { kind: 'mail', mailedTo: to, passwordHash }, session, now))) {
        throw new IdentityError('confirmation_spent')
      }
      // The memberships' copies of the address follow (orgs whose home is here; a master takes it from the feed).
      await User.updateMany({ identityId, ...(await homeScope()) }, { $set: { email: to } }, { session }).exec()
    }, { attempts: 1 })
  } catch (err: any) {
    if (err?.code === 11000) throw new IdentityError('email_taken')
    throw err
  }
  forgetIdentity(identityId)
  logger.info({ identityId: String(identityId) }, 'A person changed their own address and proved the new one')

  const identity = (await Identity.findById(identityId).exec())!
  const locale = await localeOf(identity)
  await sendEmail({ to: from, subject: NOTICE_EMAIL[locale].subject, html: noticeMail(locale, from, to) }).catch((err: unknown) => {
    logger.warn({ err: String((err as Error)?.message ?? err), identityId: String(identityId) }, 'Failed to send the notice of an address change')
    return null
  })
  return identity
}

// ── The mails ───────────────────────────────────────────────────────────────────────────────

function frame(...parts: string[]): string {
  return `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">${parts.join('\n')}</div>`
}

function codeMail(locale: Locale, from: string, to: string, code: string): string {
  const text = CODE_EMAIL[locale]
  return frame(
    `<p>${esc(text.intro.replaceAll('{from}', from).replaceAll('{to}', to))}</p>`,
    `<p style="margin: 24px 0; font-size: 28px; font-weight: bold; letter-spacing: 4px; font-family: monospace;">${code.slice(0, 4)}-${code.slice(4)}</p>`,
    `<p>${esc(text.expires)}</p>`,
    `<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>`,
  )
}

function takenMail(locale: Locale, from: string, to: string): string {
  const text = TAKEN_EMAIL[locale]
  return frame(`<p>${esc(text.intro.replaceAll('{from}', from).replaceAll('{to}', to))}</p>`, `<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>`)
}

function noticeMail(locale: Locale, from: string, to: string): string {
  const text = NOTICE_EMAIL[locale]
  // ⚠ `replaceAll`: the intro names the new address twice (until mend 3 the second stayed `{to}`).
  return frame(`<p>${esc(text.intro.replaceAll('{from}', from).replaceAll('{to}', to))}</p>`, `<p>${esc(text.warning)}</p>`)
}

/** #1430 F4: the code to the proven current address, which names the new one and says what to do if it was not them. */
function oldMail(locale: Locale, from: string, to: string, code: string): string {
  const text = OLD_EMAIL[locale]
  return frame(
    `<p>${esc(text.intro.replaceAll('{from}', from).replaceAll('{to}', to))}</p>`,
    `<p style="margin: 24px 0; font-size: 28px; font-weight: bold; letter-spacing: 4px; font-family: monospace;">${code.slice(0, 4)}-${code.slice(4)}</p>`,
    `<p>${esc(text.expires)}</p>`,
    `<p><strong>${esc(text.warning)}</strong></p>`,
  )
}

const OLD_EMAIL: Record<Locale, { subject: string; intro: string; expires: string; warning: string }> = {
  en: {
    subject: 'Someone asked to move your LGR account to another email address',
    intro: 'Someone signed in to your LGR account as {from} asked to move it to {to}. If it was you, enter this code on the account page, together with the code mailed to {to}:',
    expires: 'The code works once, for 15 minutes.',
    warning: 'If this was not you, someone knows your password: reset your password now with “Forgot password” on the sign-in page. The reset ends this request, and without this code the account does not move.',
  },
  bg: {
    subject: 'Някой поиска акаунтът ви в LGR да бъде преместен на друг имейл',
    intro: 'Някой, влязъл в акаунта ви в LGR като {from}, поиска той да бъде преместен на {to}. Ако сте били вие, въведете този код на страницата на акаунта заедно с кода, изпратен на {to}:',
    expires: 'Кодът работи веднъж, в рамките на 15 минути.',
    warning: 'Ако това не сте вие, някой знае паролата ви: сменете я веднага чрез „Забравена парола“ на страницата за вход. Смяната прекратява тази заявка, а без този код акаунтът не се премества.',
  },
  de: {
    subject: 'Jemand möchte Ihr LGR-Konto auf eine andere E-Mail-Adresse umziehen',
    intro: 'Jemand, der in Ihrem LGR-Konto als {from} angemeldet ist, möchte es auf {to} umziehen. Wenn Sie das waren, geben Sie diesen Code zusammen mit dem an {to} gesendeten Code auf der Kontoseite ein:',
    expires: 'Der Code funktioniert einmal, 15 Minuten lang.',
    warning: 'Wenn Sie das nicht waren, kennt jemand Ihr Passwort: Setzen Sie es sofort über „Passwort vergessen“ auf der Anmeldeseite zurück. Das Zurücksetzen beendet diese Anfrage, und ohne diesen Code zieht das Konto nicht um.',
  },
  mk: {
    subject: 'Некој побара вашата сметка во LGR да се премести на друга е-пошта',
    intro: 'Некој што е најавен во вашата сметка во LGR како {from} побара таа да се премести на {to}. Ако сте биле вие, внесете го овој код на страницата на сметката, заедно со кодот испратен на {to}:',
    expires: 'Кодот работи еднаш, 15 минути.',
    warning: 'Ако ова не сте вие, некој ја знае вашата лозинка: веднаш ресетирајте ја преку „Заборавена лозинка“ на страницата за најава. Ресетирањето го прекинува ова барање, а без овој код сметката не се преместува.',
  },
}

const CODE_EMAIL: Record<Locale, { subject: string; intro: string; expires: string; ignore: string }> = {
  en: {
    subject: 'Your code to change your LGR email address',
    intro: 'Someone signed in to LGR as {from} asked to change the account\'s email address to {to}. To confirm that this address is yours, enter this code on the account page:',
    expires: 'The code works once, for 15 minutes.',
    ignore: 'If this was not you, ignore this email: without the code nothing changes.',
  },
  bg: {
    subject: 'Вашият код за смяна на имейла в LGR',
    intro: 'Някой, влязъл в LGR като {from}, поиска имейлът на акаунта да бъде сменен на {to}. За да потвърдите, че адресът е ваш, въведете този код на страницата на акаунта:',
    expires: 'Кодът работи веднъж, в рамките на 15 минути.',
    ignore: 'Ако това не сте вие, игнорирайте този имейл: без кода нищо не се променя.',
  },
  de: {
    subject: 'Ihr Code zum Ändern Ihrer LGR-E-Mail-Adresse',
    intro: 'Jemand, der in LGR als {from} angemeldet ist, möchte die E-Mail-Adresse des Kontos in {to} ändern. Um zu bestätigen, dass diese Adresse Ihnen gehört, geben Sie diesen Code auf der Kontoseite ein:',
    expires: 'Der Code funktioniert einmal, 15 Minuten lang.',
    ignore: 'Wenn Sie das nicht waren, ignorieren Sie diese E-Mail: Ohne den Code ändert sich nichts.',
  },
  mk: {
    subject: 'Вашиот код за промена на е-поштата во LGR',
    intro: 'Некој што е најавен во LGR како {from} побара е-поштата на сметката да се промени во {to}. За да потврдите дека адресата е ваша, внесете го овој код на страницата на сметката:',
    expires: 'Кодот работи еднаш, 15 минути.',
    ignore: 'Ако ова не сте вие, игнорирајте ја оваа порака: без кодот ништо не се менува.',
  },
}

const TAKEN_EMAIL: Record<Locale, { subject: string; intro: string; ignore: string }> = {
  en: {
    subject: 'Your LGR email address was not changed',
    intro: 'Someone signed in to LGR as {from} asked to change the account\'s email address to {to}. This address already belongs to an LGR account, so nothing was changed. If that account is yours, sign in with it instead (or use “Forgot password”).',
    ignore: 'If this was not you, ignore this email.',
  },
  bg: {
    subject: 'Имейлът ви в LGR не беше сменен',
    intro: 'Някой, влязъл в LGR като {from}, поиска имейлът на акаунта да бъде сменен на {to}. Този адрес вече принадлежи на акаунт в LGR, затова нищо не беше променено. Ако този акаунт е ваш, влезте с него (или използвайте „Забравена парола“).',
    ignore: 'Ако това не сте вие, игнорирайте този имейл.',
  },
  de: {
    subject: 'Ihre LGR-E-Mail-Adresse wurde nicht geändert',
    intro: 'Jemand, der in LGR als {from} angemeldet ist, möchte die E-Mail-Adresse des Kontos in {to} ändern. Diese Adresse gehört bereits zu einem LGR-Konto, daher wurde nichts geändert. Wenn dieses Konto Ihnen gehört, melden Sie sich stattdessen damit an (oder nutzen Sie „Passwort vergessen“).',
    ignore: 'Wenn Sie das nicht waren, ignorieren Sie diese E-Mail.',
  },
  mk: {
    subject: 'Вашата е-пошта во LGR не беше променета',
    intro: 'Некој што е најавен во LGR како {from} побара е-поштата на сметката да се промени во {to}. Оваа адреса веќе припаѓа на сметка во LGR, па ништо не е променето. Ако таа сметка е ваша, најавете се со неа (или користете „Заборавена лозинка“).',
    ignore: 'Ако ова не сте вие, игнорирајте ја оваа порака.',
  },
}

export const NOTICE_EMAIL: Record<Locale, { subject: string; intro: string; warning: string }> = {
  en: {
    subject: 'Your LGR email address was changed',
    intro: 'The email address of your LGR account was changed from {from} to {to}. From now on you sign in with {to}, with the password chosen at the change; links and codes sent to this address no longer work.',
    // #1430 mend 3 (F-2, F-3): a concrete contact, and the mailbox too: the change needed a code mailed to it.
    warning: `If this was not you, whoever changed it knew your LGR password and could read this mailbox too: the change needs a code mailed here. Secure this mailbox now by changing its password, then write to ${LGR_SUPPORT} right away. Your organization’s administrator cannot change it back.`,
  },
  bg: {
    subject: 'Имейлът ви в LGR беше сменен',
    intro: 'Имейлът на вашия LGR акаунт беше сменен от {from} на {to}. Отсега нататък влизате с {to}, с паролата, избрана при смяната; връзките и кодовете, изпратени на този адрес, вече не работят.',
    warning: `Ако това не сте вие, който го е сменил, е знаел паролата ви за LGR и е можел да чете и тази пощенска кутия: смяната изисква код, изпратен тук. Защитете веднага тази пощенска кутия, като смените паролата ѝ, след което пишете незабавно на ${LGR_SUPPORT}. Администраторът на вашата организация не може да го върне.`,
  },
  de: {
    subject: 'Ihre LGR-E-Mail-Adresse wurde geändert',
    intro: 'Die E-Mail-Adresse Ihres LGR-Kontos wurde von {from} in {to} geändert. Ab jetzt melden Sie sich mit {to} an, mit dem bei der Änderung gewählten Passwort; an diese Adresse gesendete Links und Codes funktionieren nicht mehr.',
    warning: `Wenn Sie das nicht waren, kannte die Person, die sie geändert hat, Ihr LGR-Passwort und konnte auch dieses Postfach lesen: Die Änderung braucht einen hierher gesendeten Code. Sichern Sie dieses Postfach sofort, indem Sie sein Passwort ändern, und schreiben Sie dann umgehend an ${LGR_SUPPORT}. Der Administrator Ihrer Organisation kann sie nicht zurückändern.`,
  },
  mk: {
    subject: 'Вашата е-пошта во LGR беше променета',
    intro: 'Е-поштата на вашата LGR сметка беше променета од {from} во {to}. Отсега се најавувате со {to}, со лозинката избрана при промената; врските и кодовите испратени на оваа адреса повеќе не работат.',
    warning: `Ако ова не сте вие, тој што ја променил ја знаел вашата лозинка за LGR и можел да ја чита и оваа поштенска кутија: промената бара код испратен тука. Веднаш заштитете ја оваа поштенска кутија така што ќе ја промените нејзината лозинка, а потоа веднаш пишете на ${LGR_SUPPORT}. Администраторот на вашата организација не може да ја врати.`,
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
