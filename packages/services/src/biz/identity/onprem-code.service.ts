import { createHmac, timingSafeEqual } from 'crypto'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuthToken, Identity, Org, User, type OnpremCredentialKind } from 'db/models'
import { logger } from '../../logger/logger.js'
import { sendEmail } from '../email.service.js'
import { localeOf, type Locale } from './account.service.js'
import { CODE_LENGTH, newCode, readCode } from './member-confirmation.service.js'

/**
 * #1444: **a person with no password proves an on-prem credential with a code mailed to their PROVEN address**, never
 * with a session alone. A local password or a PIN for an org's server is a lasting way into that server, and a person
 * who signs in only with a provider (Google) has no password for `setOnpremCredential` to ask: a stolen session then set
 * one. A person with a password proves it with the password, as before.
 *
 * - `POST /auth/onprem/code { org, kind }` ({@link mailOnpremCode}) mails the code. Only to an address that is proven
 *   (`emailVerified`): an unproven one proves nothing of its mailbox (`confirm_current_address`, before anything is
 *   mailed). A person with a password is told the password proves it (`password_proves`). Mend 1 (ruling 5): the mail
 *   names what the code sets, the org and "a local password" or "a PIN for the till", and the code sets only that
 *   (`onpremFor`): a person reading the mail knows what they would allow.
 * - `PUT /auth/onprem/:org/:kind { secret, code }` redeems it ({@link redeemOnpremCode}): the code mechanism #1430 uses
 *   (B40's kind: 8 characters, an HMAC under a label of its own, `lgr-onprem-credential/1`, 15 minutes, five tries,
 *   only the newest open, used once), bound to the person, the address it went to and the person's version when it went
 *   (`tv`: a password change, a sign-out everywhere or a turn of the address ends it).
 * - At most three codes a person in 15 minutes (`code_limit`). The code is in no answer and no log (`log: false`).
 */

export const ONPREM_CODE_TTL_MS = 15 * 60_000
export const ONPREM_CODE_TRIES = 5
export const ONPREM_CODES_PER_WINDOW = 3

export class OnpremCodeError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message)
  }
}

let codeKey: Buffer | undefined
const keyOfCodes = () => (codeKey ??= createHmac('sha256', config.jwt.secret).update('lgr-onprem-credential/1').digest())
const hashOf = (id: unknown, code: string) => createHmac('sha256', keyOfCodes()).update(`${String(id)}:${code}`).digest('hex')

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

/** What a code proves: one credential, for one org (`AuthToken.onpremFor`). */
export interface OnpremCodeFor { orgId: string; kind: OnpremCredentialKind }
const forKey = (target: OnpremCodeFor) => `${target.orgId}|${target.kind}`

/** Mail the signed-in person a code that proves the on-prem credential they set, for the org it is for. */
export async function mailOnpremCode(identityId: unknown, target: OnpremCodeFor, now = new Date()): Promise<{ sentTo: string; expiresAt: Date }> {
  const person = await Identity.findById(identityId).select('+password email emailVerified isActive tokenVersion lastOrgId').exec()
  if (!person || person.isActive === false) throw new OnpremCodeError(401, 'not_a_person', 'Sign in again.')
  if (person.password) throw new OnpremCodeError(409, 'password_proves', 'Your password proves it: no code is needed.')
  if (person.emailVerified !== true) {
    throw new OnpremCodeError(409, 'confirm_current_address', 'Confirm your address first: we send a link to it from your account page.')
  }
  // The mail names the org: only one the person is a member of.
  const member = /^[0-9a-f]{24}$/.test(target.orgId) ? await User.exists({ identityId: person._id, orgId: target.orgId, isActive: true }).exec() : null
  const org: any = member ? await Org.findById(target.orgId, { name: 1 }).lean().exec() : null
  if (!org) throw new OnpremCodeError(404, 'not_a_member', 'You are not a member of that organization.')
  const purpose = 'onprem_credential' as const
  const recent = await AuthToken.countDocuments({ purpose, identityId: person._id, createdAt: { $gt: new Date(now.getTime() - ONPREM_CODE_TTL_MS) } }).exec()
  if (recent >= ONPREM_CODES_PER_WINDOW) {
    throw new OnpremCodeError(429, 'code_limit', 'Three codes went to your address in the last 15 minutes: use the newest, or try again later.')
  }
  // Only the newest is open.
  await AuthToken.updateMany({ purpose, identityId: person._id, usedAt: null }, { $set: { usedAt: now } }).exec()
  const _id = new mongoose.Types.ObjectId()
  const code = newCode()
  const expiresAt = new Date(now.getTime() + ONPREM_CODE_TTL_MS)
  await AuthToken.create({
    _id, purpose, identityId: person._id, tokenHash: hashOf(_id, code), expiresAt, email: person.email, tv: person.tokenVersion ?? 0, attempts: 0, usedAt: null,
    onpremFor: forKey(target),
  })
  const locale = await localeOf(person)
  const html = codeMail(locale, { email: person.email, org: String(org.name ?? ''), kind: target.kind }, code)
  const sent = await sendEmail({ to: person.email, subject: CODE_EMAIL[locale].subject, html, log: false }).catch((err: unknown) => {
    logger.warn({ err: String((err as Error)?.message ?? err), identityId: String(person._id) }, 'Failed to send an on-prem credential code')
    return null
  })
  if (!sent?.ok) {
    await AuthToken.updateOne({ _id, usedAt: null }, { $set: { usedAt: now } }).exec()
    throw new OnpremCodeError(502, 'code_not_sent', 'The code could not be sent. Try again in a moment.')
  }
  return { sentTo: person.email, expiresAt }
}

export type OnpremCodeRefusal = 'code_required' | 'wrong_code' | 'code_spent' | 'code_attempts'

/**
 * The code came back, for `person` as the caller read them and the credential it sets: one try is counted first (never
 * past five), then the code is compared, then its bounds (the address it went to and the version are still the
 * person's), and then it is used, once. Null when it proves the credential; a refusal code otherwise. No code at all
 * spends no try. A code mailed for another org or kind is not this one's (`code_spent`: ask for one for this).
 */
export async function redeemOnpremCode(
  person: { _id: unknown; email: string; tokenVersion?: number },
  given: unknown,
  target: OnpremCodeFor,
  now = new Date(),
): Promise<OnpremCodeRefusal | null> {
  const code = readCode(given)
  if (!code) return 'code_required'
  const mine = { purpose: 'onprem_credential' as const, identityId: person._id, onpremFor: forKey(target), usedAt: null, expiresAt: { $gt: now } }
  const token = await AuthToken.findOneAndUpdate({ ...mine, attempts: { $lt: ONPREM_CODE_TRIES } }, { $inc: { attempts: 1 } }, { new: true }).exec()
  if (!token) return (await AuthToken.exists({ ...mine, attempts: { $gte: ONPREM_CODE_TRIES } }).exec()) ? 'code_attempts' : 'code_spent'
  if (code.length !== CODE_LENGTH || !sameHash(token.tokenHash, hashOf(token._id, code))) return 'wrong_code'
  if (token.email !== person.email || token.tv !== (person.tokenVersion ?? 0)) {
    await AuthToken.updateOne({ _id: token._id, usedAt: null }, { $set: { usedAt: now } }).exec()
    return 'code_spent'
  }
  const used = await AuthToken.updateOne({ _id: token._id, usedAt: null }, { $set: { usedAt: now } }).exec()
  return used.modifiedCount ? null : 'code_spent'
}

/** Mend 1 (ruling 5): `{what}` is what the code sets (`kinds`), `{org}` the org whose server it is for. */
const CODE_EMAIL: Record<Locale, { subject: string; intro: string; kinds: Record<OnpremCredentialKind, string>; expires: string; ignore: string }> = {
  en: {
    subject: 'Your code for an on-prem server on LGR',
    intro: 'Someone signed in to LGR as {email} is setting {what} for the on-prem server of {org}. To confirm that it is you, enter this code on your account page:',
    kinds: { password: 'a local password', pin: 'a PIN for the till' },
    expires: 'The code works once, for 15 minutes.',
    ignore: 'If this was not you, do not share the code, and sign out everywhere from your account page: someone holds a session of yours.',
  },
  bg: {
    subject: 'Вашият код за локален сървър в LGR',
    intro: 'Някой, влязъл в LGR като {email}, задава {what} за локалния сървър на {org}. За да потвърдите, че сте вие, въведете този код на страницата на профила си:',
    kinds: { password: 'локална парола', pin: 'ПИН за касата' },
    expires: 'Кодът работи веднъж, в рамките на 15 минути.',
    ignore: 'Ако това не сте вие, не споделяйте кода и излезте от всички устройства от страницата на профила си: някой държи ваша сесия.',
  },
  de: {
    subject: 'Ihr Code für einen lokalen Server in LGR',
    intro: 'Jemand, der in LGR als {email} angemeldet ist, legt {what} für den lokalen Server von {org} fest. Um zu bestätigen, dass Sie es sind, geben Sie diesen Code auf Ihrer Kontoseite ein:',
    kinds: { password: 'ein lokales Passwort', pin: 'eine PIN für die Kasse' },
    expires: 'Der Code funktioniert einmal, 15 Minuten lang.',
    ignore: 'Wenn Sie das nicht waren, geben Sie den Code nicht weiter und melden Sie sich auf Ihrer Kontoseite überall ab: Jemand hält eine Sitzung von Ihnen.',
  },
  mk: {
    subject: 'Вашиот код за локален сервер во LGR',
    intro: 'Некој што е најавен во LGR како {email} поставува {what} за локалниот сервер на {org}. За да потврдите дека сте вие, внесете го овој код на страницата на вашиот профил:',
    kinds: { password: 'локална лозинка', pin: 'ПИН за касата' },
    expires: 'Кодот работи еднаш, 15 минути.',
    ignore: 'Ако ова не сте вие, не го споделувајте кодот и одјавете се од сите уреди од страницата на вашиот профил: некој држи ваша сесија.',
  },
}

function codeMail(locale: Locale, about: { email: string; org: string; kind: OnpremCredentialKind }, code: string): string {
  const text = CODE_EMAIL[locale]
  // One pass, so an org named `{email}` stays its own name.
  const said: Record<string, string> = { email: about.email, org: about.org, what: text.kinds[about.kind] }
  const intro = text.intro.replace(/\{(email|org|what)\}/g, (_, k: string) => said[k] ?? '')
  return `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">${[
    `<p>${esc(intro)}</p>`,
    `<p style="margin: 24px 0; font-size: 28px; font-weight: bold; letter-spacing: 4px; font-family: monospace;">${code.slice(0, 4)}-${code.slice(4)}</p>`,
    `<p>${esc(text.expires)}</p>`,
    `<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>`,
  ].join('\n')}</div>`
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
