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
 *    throttle, as a password change's do), and a code goes to the new address. Limited per person and per new address
 *    (`login-throttle.service.ts#emailChangeKeys`). ⚠ An address that is someone else's is answered EXACTLY as a free
 *    one (the same answer, the same work: a token written, a mail sent), so the route tells nobody who has an account;
 *    the mail to that address says it is taken, and holds no code.
 * 2. `POST /auth/email/confirm { code, newPassword }` ({@link confirmAddressChange}): the code is tried as B40's is
 *    (15 minutes, used once, five tries, only the newest, bound to the person, the address it went to and the address
 *    the person held when they asked), then in ONE transaction the address changes and its proof follows, by the two
 *    turns every change and every proof go through (`identity.service.ts#addressTurns`): `change` (the address is the
 *    new one and unproven; every provider link, every session and every open link or code of the old address ends),
 *    then `mail` (the reader of the new mailbox proved it with the password they chose here: it becomes the account's
 *    only password, the address is proven, and every on-prem credential ends). So no provider link that did not prove
 *    the new address survives, and nothing set before the proof does.
 * 3. Every session ends but the one that confirms: the route gives this browser a fresh session and refresh token, as
 *    a password change does. The OLD address is told (`NOTICE_EMAIL`).
 *
 * On a linked master both steps are refused (`edit_on_lgrai`): the person is lgrai.app's. The code is an operational
 * one-time credential: only its HMAC is stored (`AuthToken`, global: in no bundle), and it is in no answer and no log.
 */

export const ADDRESS_CHANGE_TTL_MS = 15 * 60_000
export const ADDRESS_CHANGE_TRIES = 5

/** What a request answers, for a free address and a taken one alike. */
export interface AddressChangeMailed {
  sentTo: string
  expiresAt: Date
}

/** The key of the codes' HMAC, derived from the server's own secret under a label of its own. */
let codeKey: Buffer | undefined
const keyOfCodes = () => (codeKey ??= createHmac('sha256', config.jwt.secret).update('lgr-email-change/1').digest())
const hashOf = (id: unknown, code: string) => createHmac('sha256', keyOfCodes()).update(`${String(id)}:${code}`).digest('hex')

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * The signed-in person asks to move their account to `newEmail`. Refused: on a linked master (`edit_on_lgrai`), without
 * a password (`no_password`: a person who signs in only with a provider sets one first, by the mailed link), with a
 * wrong one (`wrong_password`, which the route counts), for their own address (`email_same`) and past the limit
 * (`email_change_limit`). Otherwise the newest code goes to the new address, and every earlier one of theirs ends.
 */
export async function requestAddressChange(identityId: unknown, newEmail: string, currentPassword: string, now = new Date()): Promise<AddressChangeMailed> {
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  const person = await Identity.findById(identityId).select('+password').exec()
  if (!person || !person.isActive) throw new IdentityError('wrong_password')
  if (!person.password) throw new IdentityError('no_password')
  if (!(await verifyPassword(currentPassword, person.password))) throw new IdentityError('wrong_password')
  const address = normalizeEmail(newEmail)
  if (!EMAIL_SHAPE.test(address)) throw new IdentityError('email_invalid')
  if (address === person.email) throw new IdentityError('email_same')

  const id = String(person._id)
  // A throttle that cannot be read fails OPEN, as the sign-in's does.
  const retryAfter = await emailChangeRetryAfterSeconds(id, address).catch(err => {
    logger.warn({ err }, 'Address change throttle read failed')
    return 0
  })
  if (retryAfter > 0) throw new IdentityError('email_change_limit')
  await recordEmailChange(id, address).catch(err => logger.warn({ err }, 'Address change throttle write failed'))

  // ⚠ No enumeration: a taken address costs the same work as a free one, and is answered the same. Its token is written
  // spent, so no code exists for it; its mail says the address is taken.
  const taken = await emailInUse(address, { identityId: person._id })
  const _id = new mongoose.Types.ObjectId()
  const code = newCode()
  const expiresAt = new Date(now.getTime() + ADDRESS_CHANGE_TTL_MS)
  await AuthToken.updateMany({ purpose: 'email_change', identityId: person._id, usedAt: null }, { $set: { usedAt: now } }).exec()
  await AuthToken.create({
    _id, purpose: 'email_change', identityId: person._id, tokenHash: hashOf(_id, code), expiresAt,
    email: address, fromEmail: person.email, attempts: 0, usedAt: taken ? now : null,
  })

  const locale = await localeOf(person)
  const html = taken ? takenMail(locale, person.email, address) : codeMail(locale, person.email, address, code)
  const sent = await sendEmail({
    to: address,
    subject: (taken ? TAKEN_EMAIL : CODE_EMAIL)[locale].subject,
    html,
    // The code is in no log, the mail log included; a taken address's mail is kept out the same way.
    log: false,
  }).catch((err: unknown) => {
    logger.warn({ err: String((err as Error)?.message ?? err), identityId: id }, 'Failed to send an address change code')
    return null
  })
  if (!sent?.ok) {
    await AuthToken.updateOne({ _id, usedAt: null }, { $set: { usedAt: now } }).exec()
    throw new IdentityError('confirmation_not_sent')
  }
  return { sentTo: address, expiresAt }
}

/**
 * The code came back, with the password the new mailbox's reader chooses. One try is counted first (never past five),
 * then the code is compared, then its bounds: the person still holds the address they asked from. Then, in one
 * transaction, the code is used and the address turns (`change`, then `mail`; see the module's note). Answers the person
 * as the turn left them (the route signs this browser in again on it), and mails the old address the notice.
 */
export async function confirmAddressChange(identityId: unknown, given: unknown, newPassword: unknown, now = new Date()) {
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  // Checked before a try of the code is spent.
  if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN || newPassword.length > 256) {
    throw new IdentityError('confirmation_password')
  }
  const mine = { purpose: 'email_change' as const, identityId, usedAt: null, expiresAt: { $gt: now } }
  const token = await AuthToken.findOneAndUpdate({ ...mine, attempts: { $lt: ADDRESS_CHANGE_TRIES } }, { $inc: { attempts: 1 } }, { new: true }).exec()
  if (!token) {
    const triedOut = await AuthToken.exists({ ...mine, attempts: { $gte: ADDRESS_CHANGE_TRIES } }).exec()
    throw new IdentityError(triedOut ? 'confirmation_attempts' : 'confirmation_spent')
  }
  const code = readCode(given)
  if (code.length !== CODE_LENGTH || !sameHash(token.tokenHash, hashOf(token._id, code))) {
    throw new IdentityError((token.attempts ?? 0) >= ADDRESS_CHANGE_TRIES ? 'confirmation_attempts' : 'confirmation_wrong')
  }
  const spend = () => AuthToken.updateOne({ _id: token._id, usedAt: null }, { $set: { usedAt: now } }).exec()
  const person: any = await Identity.findById(identityId, { email: 1 }).lean().exec()
  const to = token.email
  const from = token.fromEmail
  if (!person || !to || !from || person.email !== from) {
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
      const moved = await Identity.updateOne({ _id: identityId, email: from }, { $set: { email: to } }, { session }).exec()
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
    `<p>${esc(text.intro.replace('{from}', from).replace('{to}', to))}</p>`,
    `<p style="margin: 24px 0; font-size: 28px; font-weight: bold; letter-spacing: 4px; font-family: monospace;">${code.slice(0, 4)}-${code.slice(4)}</p>`,
    `<p>${esc(text.expires)}</p>`,
    `<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>`,
  )
}

function takenMail(locale: Locale, from: string, to: string): string {
  const text = TAKEN_EMAIL[locale]
  return frame(`<p>${esc(text.intro.replace('{from}', from).replace('{to}', to))}</p>`, `<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>`)
}

function noticeMail(locale: Locale, from: string, to: string): string {
  const text = NOTICE_EMAIL[locale]
  return frame(`<p>${esc(text.intro.replace('{from}', from).replace('{to}', to))}</p>`, `<p>${esc(text.warning)}</p>`)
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

const NOTICE_EMAIL: Record<Locale, { subject: string; intro: string; warning: string }> = {
  en: {
    subject: 'Your LGR email address was changed',
    intro: 'The email address of your LGR account was changed from {from} to {to}. From now on you sign in with {to}, with the password chosen at the change; links and codes sent to this address no longer work.',
    warning: 'If this was not you, someone who knew your password changed it: contact the administrator of your organization right away.',
  },
  bg: {
    subject: 'Имейлът ви в LGR беше сменен',
    intro: 'Имейлът на вашия LGR акаунт беше сменен от {from} на {to}. Отсега нататък влизате с {to}, с паролата, избрана при смяната; връзките и кодовете, изпратени на този адрес, вече не работят.',
    warning: 'Ако това не сте вие, някой, който е знаел паролата ви, го е сменил: свържете се веднага с администратора на вашата организация.',
  },
  de: {
    subject: 'Ihre LGR-E-Mail-Adresse wurde geändert',
    intro: 'Die E-Mail-Adresse Ihres LGR-Kontos wurde von {from} in {to} geändert. Ab jetzt melden Sie sich mit {to} an, mit dem bei der Änderung gewählten Passwort; an diese Adresse gesendete Links und Codes funktionieren nicht mehr.',
    warning: 'Wenn Sie das nicht waren, hat jemand, der Ihr Passwort kannte, sie geändert: Wenden Sie sich sofort an den Administrator Ihrer Organisation.',
  },
  mk: {
    subject: 'Вашата е-пошта во LGR беше променета',
    intro: 'Е-поштата на вашата LGR сметка беше променета од {from} во {to}. Отсега се најавувате со {to}, со лозинката избрана при промената; врските и кодовите испратени на оваа адреса повеќе не работат.',
    warning: 'Ако ова не сте вие, некој што ја знаел вашата лозинка ја променил: веднаш контактирајте го администраторот на вашата организација.',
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
