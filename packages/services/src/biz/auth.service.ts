import { createHash, randomBytes } from 'crypto'
import { AuthToken, Code, Identity, Invite, LocalCredential, Org, User, OrgApp, type IIdentity, type IOrg, type IUser } from 'db/models'
import { giveStartingRole, seedBuiltinRoles, startingRoleFields, startingRoleOf, type StartingRole } from './access/role.service'
import { HomeElsewhereError, homeNewOrg, isHomeHere, unhomeNewOrg } from 'db/home/home'
import { MODULES, APP_IDS } from 'config/constants'
import { liveRoleOf } from './access/live'
import { NO_ROLE_MESSAGE } from './access/evaluate'
import { config, nodeRole } from 'config'
import { logger } from '../logger/logger.js'
import { inviteDao } from '../dao/invite.dao.js'
import { ACTIVATION_CODE_LENGTH, codeDao } from '../dao/code.dao.js'
import { sendEmail, withoutLink } from './email.service.js'
import { allocateOperatorCode } from './sequence.service.js'
import {
  IdentityError,
  addressTurns,
  canOrgAdminManageCredentials,
  createIdentity,
  discardIdentity,
  emailInUse,
  normalizeEmail,
  provenByMail,
} from './identity/identity.service.js'
import { inTransaction } from './transaction.js'
import {
  chooseLanding,
  findLoginCandidates,
  forgetIdentity,
  forgetMembership,
  keptOnServer,
  membershipsOf,
  verifyPassword,
  type Membership,
} from './identity/session.service.js'

export interface RegisterInput {
  orgName?: string
  orgSlug?: string
  email: string
  username: string
  password: string
  firstName: string
  middleName?: string
  lastName: string
  baseCurrency?: string
  locale?: string
  inviteCode?: string
}

export interface LoginInput {
  /** A username or an email address. */
  username: string
  password: string
  /**
   * The legacy path: sign in to ONE org by its slug. Scripts, skills and the pre-identity UI send
   * it; the identity UI does not, and lets the person choose.
   */
  orgSlug?: string
  /** The org this browser was last in (plan rule 5). Honoured only if it is one of the person's. */
  preferredOrgId?: string
  /**
   * FR-20.40: whether a LOCAL password may sign in, on a master. False through the tunnel (P3):
   * local credentials work on the LAN and the console only.
   */
  localAllowed?: boolean
}

/** An org session's claims: `tokenize()` plus, for a linked membership, the person and `tv`. */
/** `amr: ['pin']` marks a session a till PIN made, which reaches the till only (`pinScopeRefusal`). */
export type SessionUser = UserTokenized & { iid?: string; tv?: number; amr?: string[] }

/**
 * A sign-in either lands in one org (`session`) or proves who the person is without picking an
 * org for them (`choose`: several memberships and none to land in, or none at all).
 */
export type LoginResult =
  | { kind: 'session'; user: SessionUser; org: IOrg; memberships: Membership[] }
  | { kind: 'choose'; identity: IIdentity; memberships: Membership[] }

export interface UserTokenized {
  id: string
  email: string
  username: string
  firstName: string
  lastName: string
  orgId: string
  operatorCode?: string
  /**
   * FR-27.5: the role and its version. The grant itself is read live, never from here. FR-27 P3-5: the token carries
   * no `role`, `permissions` or `areas` any more; a token issued before still does, and nothing reads them.
   */
  rid?: string
  rv?: number
}

/**
 * The settings a brand-new org starts with. One definition for every path that creates an org:
 * password registration and OAuth sign-up had drifted apart (the OAuth copy enabled no modules).
 *
 * ⚠ The printer gate is written off (owner, FR-23 finding 4): an org opts in when its sales print
 * here. Explicit, because UNSET reads as ON and a real till depends on that: an org from before the
 * gate must not lose it silently (`scripts/printer-gate-off.ts` sets the others, one by one).
 */
export function defaultOrgSettings(opts: { baseCurrency?: string; locale?: string } = {}) {
  return {
    baseCurrency: opts.baseCurrency || 'EUR',
    fiscalYearStart: 1,
    dateFormat: 'DD.MM.YYYY',
    // #1402: Bulgarian time, as the model's default (`org.model.ts`); Europe/Berlin was an hour behind.
    timezone: 'Europe/Sofia',
    locale: opts.locale || 'en',
    taxConfig: {
      vatEnabled: true,
      defaultVatRate: 20,
      vatRates: [
        { name: 'Standard', rate: 20 },
        { name: 'Reduced', rate: 5 },
        { name: 'Zero', rate: 0 },
      ],
      taxIdLabel: 'VAT ID',
    },
    payroll: {
      payFrequency: 'monthly',
      socialSecurityRate: 0,
      healthInsuranceRate: 0,
      pensionRate: 0,
    },
    modules: [...MODULES],
    cashRegister: { requireConnectedDevice: false },
  }
}

/**
 * Everything a brand-new org needs once its first admin exists: ownership, every app switched on
 * (freemium), the default permission sets, and the admin in the Administrator set.
 *
 * ⚠ OAuth sign-up skipped all of it: its org had no permission sets and no app rows, so its admin
 * held the role's defaults instead of the Administrator set's every-permission (S-23).
 */
export async function provisionNewOrg(org: IOrg, admin: IUser): Promise<void> {
  org.ownerId = admin._id
  await org.save()

  await Promise.all(
    APP_IDS.map(appId =>
      OrgApp.create({ orgId: org._id, appId, enabled: true, activatedAt: new Date(), activatedBy: admin._id }),
    ),
  )

  // FR-27.3: the ten built-in roles, and the founder the Administrator. FR-27 P3-5 (#529): the role alone. FR-27 P3-6:
  // a new org gets no permission sets at all.
  await seedBuiltinRoles(org._id)
  await giveStartingRole(org._id, admin._id, await startingRoleOf(org._id, { legacyRole: 'admin' }))
}

export interface RegisterOptions {
  /**
   * FR-20.17 (#350): the first admin of a master, registered through its setup console. The
   * one-time setup token behind that console proves more than an emailed link would (it takes
   * administrator rights on the server itself), and an Air-gapped master has no mail at all: the
   * person and the membership are active at once, and no activation is sent.
   * ⚠ Only for founding an org. Someone joining by invite still proves their address.
   */
  activeFromSetup?: boolean
}

export async function register(
  input: RegisterInput,
  opts: RegisterOptions = {},
): Promise<{ org: IOrg; user: IUser; activationToken: string; active: boolean }> {
  const active = !!opts.activeFromSetup && !input.inviteCode
  // ⚠ Multi-org: registering is for someone new to LGR. A person who already has an account (an
  // identity, or before the migration any user) signs in instead, then joins or founds an org as
  // themselves: a second registration would make a second person with the same address.
  if (await emailInUse(input.email)) throw new IdentityError('account_exists')

  let existingOrg: IOrg | null = null
  let invite: Awaited<ReturnType<typeof inviteDao.findByCode>> = null
  let start: StartingRole | null = null

  // Everything that can refuse is checked before anything is written.
  if (input.inviteCode) {
    // Invite-based registration: join existing org
    invite = await inviteDao.findByCode(input.inviteCode)
    if (!invite) throw new Error('Invalid invite code')

    const validation = inviteDao.validate(invite)
    if (!validation.valid) throw new Error(validation.reason || 'Invite is not valid')
    // FR-20 B40 (mend 6, review 5 E): an invitation that names a membership an org's server holds makes no membership
    // here, as `account.service#joinOrgByInvite` refuses it (its org moved back to lgrai.app, or it never was a server's).
    if (invite.existingMember === true) throw new IdentityError('invite_invalid')

    if (invite.targetEmail && normalizeEmail(invite.targetEmail) !== normalizeEmail(input.email)) {
      throw new Error('This invite is for a different email address')
    }

    existingOrg = await Org.findById(invite.orgId)
    if (!existingOrg) throw new Error('Organization not found')
    // FR-20.5: never a membership in an org whose home is elsewhere; joining it is carried to its master.
    if (!(await isHomeHere(existingOrg._id))) throw new Error('This organization is managed on its own server. Join it there.')
    if (await User.exists({ orgId: existingOrg._id, username: input.username })) {
      throw new Error('This username is already taken in this organization')
    }
    // FR-27 P3-2: the invite's role, as joining by invite gives it (`joinOrgByInvite`): with no role, sign-in refuses
    // the membership. #1628: read here, before anything is written.
    start = await startingRoleOf(existingOrg._id, { roleId: invite.assignRoleId })
  } else {
    // Normal registration: create new org
    if (!input.orgName || !input.orgSlug) throw new Error('Organization name and slug are required')
    if (await Org.findOne({ slug: input.orgSlug })) throw new Error('Organization slug already taken')
  }

  const hashedPassword = await Bun.password.hash(input.password)

  // The person first: the unique address is the lock. A concurrent registration of the same email
  // loses here, before it has consumed an invite or founded an org.
  const identity = await createIdentity(
    {
      email: input.email,
      password: hashedPassword,
      // #1411: whoever registers has proven nothing about the address, so their password is the registration's: the
      // activation link's reader chooses the account's own, and an administrator's switch-on ends it (`adminActivated`).
      // Setup's first admin is the exception, proven by the setup token (`activeFromSetup`).
      passwordSetBy: active ? 'self' : 'registration',
      firstName: input.firstName,
      middleName: input.middleName,
      lastName: input.lastName,
      isActive: active, // otherwise, until the activation link proves the address
    },
    'account_exists',
  )

  let org: IOrg | undefined
  let createdOrg = false
  let inviteClaimed = false
  let user: IUser | undefined
  try {
    if (invite) {
      const updated = await inviteDao.incrementUseCount(String(invite._id))
      if (!updated) throw new Error('Invite could not be used')
      inviteClaimed = true
      org = existingOrg!
    } else {
      org = await Org.create({
        name: input.orgName,
        slug: input.orgSlug,
        settings: defaultOrgSettings({ baseCurrency: input.baseCurrency, locale: input.locale }),
        subscription: { plan: 'free', maxUsers: 5 },
      })
      createdOrg = true
      // FR-20.18: on a master the new org is the master's, before any write for it.
      await homeNewOrg(org._id)
    }

    // Assign operator code atomically (SUPTO compliance — every user needs one)
    const operatorCode = await allocateOperatorCode(String(org._id))

    user = await User.create({
      email: normalizeEmail(input.email),
      username: input.username,
      password: hashedPassword, // the legacy copy, kept in step until it is retired
      identityId: identity._id,
      firstName: input.firstName,
      middleName: input.middleName,
      lastName: input.lastName,
      operatorCode,
      orgId: org._id,
      isActive: active,
      // FR-27 P3-5 (#529): no legacy role, sets or permissions; the role alone, with its history entry.
      ...startingRoleFields(start, invite?.inviterId),
    })

    if (!invite) await provisionNewOrg(org, user)
  } catch (err) {
    // Leave no half-registered person behind: they could not register again with this address.
    await discardIdentity(identity._id)
    if (user) await User.deleteOne({ _id: user._id }).catch(() => undefined)
    if (createdOrg && org) {
      await Org.deleteOne({ _id: org._id }).catch(() => undefined)
      await unhomeNewOrg(org._id).catch(() => undefined)
    }
    if (inviteClaimed) await inviteDao.releaseUse(String(invite!._id)).catch(() => undefined)
    // #1832: two at once. The second meets the first's row, and is told as one who comes later is.
    const taken = (err as { code?: unknown; keyPattern?: Record<string, unknown> })?.code === 11000 ? (err as { keyPattern?: Record<string, unknown> }).keyPattern ?? {} : {}
    if (!user && org && 'username' in taken) throw new Error('This username is already taken in this organization')
    if (!org && 'slug' in taken) throw new Error('Organization slug already taken')
    throw err
  }

  logger.info({ orgId: org._id, userId: user._id }, 'New organization registered')

  // FR-20.17: setup's first admin is active already. Nothing to prove by mail, nothing sent.
  if (active) return { org, user, activationToken: '', active }

  // Generate activation code
  const { token: activationToken } = await codeDao.createActivationCode(String(user._id), String(org._id), config.email.activationTokenTtlMinutes, input.email)

  // Send activation email (non-fatal)
  await sendActivationEmail({
    to: input.email,
    firstName: input.firstName,
    orgName: org.name,
    orgId: String(org._id),
    userId: String(user._id),
    code: activationToken,
  })

  // ⚠ S-06: `activationToken` is returned to the CALLER of this function (tests read it), never
  // to an HTTP client. `POST /auth/register` used to echo it in its response, so whoever
  // registered could activate without ever seeing the email, and the check proved nothing.
  return { org, user, activationToken, active }
}

// ── B29: registering through a server's invitation ─────────────────────────────────────────

/** What registering through a server's invitation answers. `activationToken` is the caller's, never HTTP's (S-06). */
export interface PersonRegistered {
  joinsOn: 'server'
  org: IOrg
  identity: IIdentity
  activationToken: string
}

/**
 * B29 (journey row 4): registering with the code of an invitation that an org's own server proposed,
 * for an org that lives there, makes the PERSON and nothing else: inactive, with the password they
 * chose, until the link this mails proves the address. No membership and no use of the invitation:
 * the person signs in and accepts it (`member-join.service#acceptNodeInvite`), and the org's server
 * makes the membership when it takes the join.
 *
 * Null for every other code, which `register()` answers as it always did. The refusals are
 * `register()`'s, in its order.
 */
export async function registerForServerInvite(input: RegisterInput): Promise<PersonRegistered | null> {
  if (!input.inviteCode) return null
  const invite = await inviteDao.findByCode(input.inviteCode)
  if (!invite || invite.origin !== 'node') return null
  const org = await Org.findById(invite.orgId)
  if (!org || (await isHomeHere(org._id))) return null

  if (await emailInUse(input.email)) throw new IdentityError('account_exists')
  const validation = inviteDao.validate(invite)
  if (!validation.valid) throw new Error(validation.reason || 'Invite is not valid')
  if (invite.targetEmail && normalizeEmail(invite.targetEmail) !== normalizeEmail(input.email)) {
    throw new Error('This invite is for a different email address')
  }

  const identity = await createIdentity(
    {
      email: input.email,
      password: await Bun.password.hash(input.password),
      passwordSetBy: 'registration', // #1411: the activation link's reader chooses the account's own
      firstName: input.firstName,
      middleName: input.middleName,
      lastName: input.lastName,
      isActive: false, // until the link proves the address
    },
    'account_exists',
  )
  try {
    const activationToken = await issuePersonActivation(identity, org)
    logger.info({ identityId: identity._id, orgId: org._id }, 'A person registered through a server\'s invitation')
    return { joinsOn: 'server', org, identity, activationToken }
  } catch (err) {
    await discardIdentity(identity._id)
    throw err
  }
}

const hashCode = (code: string) => createHash('sha256').update(code).digest('hex')

/**
 * B29: the activation link of a PERSON, where `activationUrl` names a membership. Same page, and the
 * same rules: the code rides in the fragment and is never called `token`.
 */
export function personActivationUrl(identityId: string, code: string): string {
  return `${config.email.appUrl}/auth/activate#identityId=${encodeURIComponent(identityId)}&code=${encodeURIComponent(code)}`
}

/**
 * Store a new activation code for the person and mail its link. The code is kept where a reset link's
 * is (`AuthToken`, only its SHA-256, single use) and ends any earlier one. Lives as long as a
 * membership's activation link. `org` is the one the invitation names, when it can still be read.
 */
async function issuePersonActivation(identity: IIdentity, org: IOrg | null): Promise<string> {
  const code = randomBytes(32).toString('base64url')
  const now = new Date()
  await AuthToken.updateMany({ identityId: identity._id, purpose: 'identity_activation', usedAt: null }, { $set: { usedAt: now } }).exec()
  await AuthToken.create({
    purpose: 'identity_activation',
    identityId: identity._id,
    tokenHash: hashCode(code),
    // B40 (mend 4): the address it goes to. The link proves the address only while the person still has it.
    email: identity.email,
    expiresAt: new Date(now.getTime() + config.email.activationTokenTtlMinutes * 60_000),
  })
  await sendPersonActivationEmail(identity, org, personActivationUrl(String(identity._id), code))
  return code
}

/**
 * B29: open a person's activation link. The person it names becomes active, with the address proven,
 * and nothing else: no membership is touched (they join by accepting the invitation). The code is
 * single use. False answers a code that is wrong, expired, used or another person's, which the route
 * answers as a membership's bad link. A person whose address was proven before is never brought back
 * by a link: their state is someone else's to change. B40 (mend 4): the link proves only the address it was mailed to
 * (`email` on the token), so a person whose address changed since is not activated by it (the change also ended it).
 *
 * #1411: the reader of the mailbox chooses the password here (`newPassword`), and the proof ends everything set before
 * it (`identity.service.ts#provenByMail`), in one transaction with the use of the code. Answers the person as they are
 * now (the new `tokenVersion`), for the session the route gives the activating browser, or null.
 *
 * #1411 (mend 2): the link is checked before the password is hashed, so a wrong one costs no argon2 work. #1411 (mend 3):
 * a wrong code costs the link nothing (a code is 256 bits): a stranger's misses never spend the person's link, and the
 * route throttles the address that misses (`login-throttle.service.ts#activationKeys`). A code of another length than a
 * mailed one is no link.
 */
export async function activatePerson(identityId: string, code: string, newPassword: string): Promise<IIdentity | null> {
  if (!/^[0-9a-f]{24}$/i.test(identityId) || typeof code !== 'string' || code.length !== ACTIVATION_CODE_LENGTH) return null
  const now = new Date()
  const open = { tokenHash: hashCode(code), identityId, purpose: 'identity_activation' as const, usedAt: null, expiresAt: { $gt: now } }
  if (!(await AuthToken.exists(open).exec())) return null
  const hash = await Bun.password.hash(newPassword)
  const done = await inTransaction(async session => {
    const row = await AuthToken.findOneAndUpdate(open, { $set: { usedAt: now } }, { new: true, session }).exec()
    // A link that proves nothing is spent all the same, as a bad link always was.
    return !!row && (await provenByMail(row.identityId, row.email, hash, session, { now, unproven: true }))
  })
  if (!done) return null
  forgetIdentity(identityId)
  return Identity.findById(identityId).exec()
}

/** The membership's activation link was refused: the code is spent and nothing else is written. */
class ActivationRefused extends Error {}

/**
 * Open a membership's activation link (`activationUrl`): the membership and its person go live, with the password its
 * reader chose (`newPassword`). #1411: the link proves the address it was mailed to (`email` on the code, B40 mend 4),
 * so, in one transaction with the use of the code and the membership's activation, everything set on the account before
 * it ends (`identity.service.ts#provenByMail`): a registration at someone else's address leaves its registrant nothing.
 * A link whose address is not the person's (it names none, or another) proves nothing and activates nothing. A
 * membership an administrator switched off (`deactivatedAt`) is never brought back by its link. Null for every refusal,
 * which the route answers as one bad link.
 *
 * #1411 (mend 2): a membership's link proves only an address that nothing proved before (`unproven`): a person proven
 * already (by an earlier link, a reset, a provider) keeps every credential, and the link activates nothing. Every
 * refused code is spent, a switched-off membership's too. #1411 (mend 3): a WRONG code (one that finds no open link)
 * spends nothing: the link is the person's until they use it or it expires, whoever tries codes against it, and the route
 * throttles the address that tries (`login-throttle.service.ts#activationKeys`).
 */
export async function activateMembership(
  userId: string,
  code: string,
  newPassword: string,
): Promise<{ member: IUser; identity: IIdentity | null } | null> {
  if (!/^[0-9a-f]{24}$/i.test(userId)) return null
  const row = await codeDao.findActivationCode(userId, code)
  if (!row) return null
  const member = await User.findById(userId).exec()
  if (!member || member.deactivatedAt) {
    await Code.deleteOne({ _id: row._id }).exec()
    return null
  }
  const hash = await Bun.password.hash(newPassword)
  const now = new Date()
  try {
    await inTransaction(async session => {
      // The code is used once: of two concurrent openings, one deletes it, and the other is refused.
      const used = await Code.deleteOne({ _id: row._id, type: 'user_activation' }, { session }).exec()
      if (used.deletedCount !== 1) throw new ActivationRefused()
      if (member.identityId) {
        if (!(await provenByMail(member.identityId, row.email, hash, session, { now, unproven: true }))) throw new ActivationRefused()
      } else {
        // Before the identity migration: the membership is the account, and its own password and links are its credentials.
        if (!row.email || normalizeEmail(row.email) !== normalizeEmail(member.email)) throw new ActivationRefused()
        await User.updateOne({ _id: member._id }, { $set: { password: hash, oauthProviders: [] } }, { session }).exec()
      }
      const live = await User.updateOne({ _id: member._id, deactivatedAt: null }, { $set: { isActive: true } }, { session }).exec()
      if (!live.matchedCount) throw new ActivationRefused()
    })
  } catch (err) {
    if (!(err instanceof ActivationRefused)) throw err
    // Refused inside: nothing was written, so the spent code goes now (a bad link is spent, as before).
    await Code.deleteOne({ _id: row._id }).exec()
    return null
  }
  if (member.identityId) forgetIdentity(member.identityId)
  forgetMembership(userId)
  const fresh = await User.findById(userId).exec()
  const identity = member.identityId ? await Identity.findById(member.identityId).exec() : null
  return fresh ? { member: fresh, identity } : null
}

type MailLocale = 'en' | 'bg' | 'de' | 'mk'

const PERSON_ACTIVATION_EMAIL: Record<MailLocale, { subject: string; intro: string; introAlone: string; button: string; expires: string; ignore: string }> = {
  en: {
    subject: 'Activate your LGR account',
    intro: 'Welcome to LGR, {name}! Activate your account, then sign in to accept the invitation to {org}.',
    introAlone: 'Welcome to LGR, {name}! Activate your account, then sign in to accept your invitation.',
    button: 'Activate account',
    expires: 'The link works for {minutes} minutes.',
    ignore: 'If you did not create an account, ignore this email.',
  },
  bg: {
    subject: 'Активирайте акаунта си в LGR',
    intro: 'Добре дошли в LGR, {name}! Активирайте акаунта си, след това влезте, за да приемете поканата за {org}.',
    introAlone: 'Добре дошли в LGR, {name}! Активирайте акаунта си, след това влезте, за да приемете поканата.',
    button: 'Активиране на акаунта',
    expires: 'Връзката е валидна {minutes} минути.',
    ignore: 'Ако не сте създавали акаунт, пренебрегнете този имейл.',
  },
  de: {
    subject: 'Aktivieren Sie Ihr LGR-Konto',
    intro: 'Willkommen bei LGR, {name}! Aktivieren Sie Ihr Konto und melden Sie sich dann an, um die Einladung zu {org} anzunehmen.',
    introAlone: 'Willkommen bei LGR, {name}! Aktivieren Sie Ihr Konto und melden Sie sich dann an, um die Einladung anzunehmen.',
    button: 'Konto aktivieren',
    expires: 'Der Link ist {minutes} Minuten gültig.',
    ignore: 'Wenn Sie kein Konto angelegt haben, ignorieren Sie diese E-Mail.',
  },
  mk: {
    subject: 'Активирајте ја вашата сметка во LGR',
    intro: 'Добредојдовте во LGR, {name}! Активирајте ја сметката, а потоа најавете се за да ја прифатите поканата за {org}.',
    introAlone: 'Добредојдовте во LGR, {name}! Активирајте ја сметката, а потоа најавете се за да ја прифатите поканата.',
    button: 'Активирај ја сметката',
    expires: 'Врската важи {minutes} минути.',
    ignore: 'Ако не сте создале сметка, игнорирајте ја оваа порака.',
  },
}

/**
 * Mail a person's activation link in the org's language. Never throws: a failed send must not fail
 * the registration. With no mail key, outside production, the link is logged at warn level as
 * `{ to, activationUrl }`, as a membership's is: the one copy of it that exists without a mailbox.
 * With no org (a resend whose invitation can no longer be read) it is in English and names none.
 */
async function sendPersonActivationEmail(identity: IIdentity, org: IOrg | null, url: string): Promise<void> {
  const wanted = org?.settings?.locale
  const text = PERSON_ACTIVATION_EMAIL[(wanted && wanted in PERSON_ACTIVATION_EMAIL ? wanted : 'en') as MailLocale]
  // Function replacers: a `$` in a name is text, never a replacement pattern.
  const fill = (s: string) => s
    .replace('{name}', () => identity.firstName)
    .replace('{org}', () => org?.name ?? '')
    .replace('{minutes}', () => String(config.email.activationTokenTtlMinutes))
  const html = `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<p>${esc(fill(org ? text.intro : text.introAlone))}</p>
<p style="margin: 32px 0;">
  <a href="${esc(url)}" style="background:#1976d2;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">${esc(text.button)}</a>
</p>
<p style="color:#666;font-size:13px;">${esc(fill(text.expires))} ${esc(text.ignore)}</p>
</div>`
  try {
    // #1411 (mend 3): the mail log keeps the text without the link: a one-time code is never stored readable.
    const result = await sendEmail({ to: identity.email, subject: text.subject, html, logBody: withoutLink(html, url) })
    if (!result.ok && result.reason === 'not_configured' && process.env.NODE_ENV !== 'production') {
      logger.warn({ to: identity.email, activationUrl: url }, 'Email not configured: activation link for local use')
    }
  } catch (err) {
    logger.warn({ err, identityId: identity._id }, 'Failed to send an activation email')
  }
}

/**
 * The link an activation email carries.
 *
 * ⚠ The code rides in the URL FRAGMENT. A fragment is never sent to a server, so it cannot land
 * in an access log or a proxy, and the page clears it before posting it. It is also never called
 * `token`: every SPA router treats `?token=` as a session handoff (FR-14.24), which would strip
 * or reject the parameter before the page could read it. Same shape as `/auth/desktop-redeem`.
 */
export function activationUrl(userId: string, code: string): string {
  return `${config.email.appUrl}/auth/activate#userId=${encodeURIComponent(userId)}&code=${encodeURIComponent(code)}`
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Mail an activation link. Never throws: a failed send must not fail the registration that
 * triggered it, and the person can always ask for another (`resendActivation`).
 */
async function sendActivationEmail(opts: {
  to: string
  firstName: string
  orgName?: string
  orgId: string
  userId: string
  code: string
}): Promise<void> {
  const url = activationUrl(opts.userId, opts.code)
  const minutes = config.email.activationTokenTtlMinutes
  try {
    const html = `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<h2>Welcome to LGR, ${esc(opts.firstName)}!</h2>
<p>Your account has been created for organization <strong>${esc(opts.orgName)}</strong>.</p>
<p>Please activate your account within <strong>${minutes} minutes</strong>:</p>
<p style="margin: 32px 0;">
  <a href="${url}" style="background:#1976d2;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">
    Activate Account
  </a>
</p>
<p>Or copy: <a href="${url}">${url}</a></p>
<p>The link expired? Open ${esc(config.email.appUrl)}/auth/activate and ask for a new one.</p>
<p style="color:#999;font-size:12px;">If you did not create an account, please ignore this email.</p>
</div>`
    // #1411 (mend 3): the mail log keeps the text without the link. The row is the org's (`orgId`), so it is in the org's
    // backup bundle, which its administrator downloads: a code in it activated a waiting member with a password of theirs.
    const result = await sendEmail({ to: opts.to, subject: 'Activate your LGR account', html, logBody: withoutLink(html, url), orgId: opts.orgId })
    // With no SendGrid key (local dev) the link would otherwise exist nowhere a developer can
    // reach, now that the register response no longer carries the code. Never in production:
    // there a missing key is a misconfiguration, and a log is no place for a credential.
    if (!result.ok && result.reason === 'not_configured' && process.env.NODE_ENV !== 'production') {
      logger.warn({ to: opts.to, activationUrl: url }, 'Email not configured — activation link for local use')
    }
  } catch (err) {
    logger.warn({ err, userId: opts.userId }, 'Failed to send activation email')
  }
}

/** A second resend while the previous link is still valid is ignored for this long. */
const RESEND_COOLDOWN_MS = 60_000

/**
 * Mail a new activation link to every account still waiting for activation under `email`.
 *
 * "Waiting" means never deactivated by an admin (`deactivatedAt` unset), the person's address not
 * proven, and either the membership or the person is `isActive: false`, or (#1411, mend 2) the person
 * has no password: an administrator's switch-on ends a registrant's password (`adminActivated`), and
 * the link is how the person chooses theirs. A person whose address is proven gets no membership link:
 * it would prove nothing, and activate nothing.
 * An admin-deactivated account must not be revivable by its owner asking for a link.
 * B29: a person who registered through a server's invitation waits in no membership; they get a new
 * link of the person's kind (`resendPersonActivation`).
 *
 * Callers answer the HTTP request identically whatever this finds, so it cannot be used to
 * learn whether an address has an account. It resolves to nothing for the same reason.
 */
export async function resendActivation(email: string): Promise<void> {
  const typed = email.trim()
  if (!typed) return

  const rows = await User.find({
    email: { $in: [...new Set([typed, typed.toLowerCase()])] },
    deactivatedAt: null,
  })
    .limit(20)
    .exec()
  const ids = rows.map(u => u.identityId).filter(Boolean)
  const people = ids.length ? await Identity.find({ _id: { $in: ids } }).select('isActive emailVerified +password').lean().exec() : []
  const personOf = new Map(people.map(p => [String(p._id), p]))
  const pending = rows.filter(u => {
    const person = u.identityId ? personOf.get(String(u.identityId)) : undefined
    if (!person) return !u.isActive
    return person.emailVerified !== true && (!u.isActive || !person.isActive || !person.password)
  }).slice(0, 5)

  for (const user of pending) await mailMembershipLink(user)
  await resendPersonActivation(typed)
}

/**
 * A new activation link for this membership, mailed to its address. A request while the last link still works is
 * ignored in its first minute ({@link RESEND_COOLDOWN_MS}); an expired one is replaced at once.
 */
async function mailMembershipLink(user: IUser): Promise<void> {
  const latest = await Code.findOne({ userId: user._id, type: 'user_activation' })
    .sort({ createdAt: -1 })
    .lean()
    .exec()
  if (
    latest &&
    latest.validTo.getTime() > Date.now() &&
    Date.now() - new Date(latest.createdAt).getTime() < RESEND_COOLDOWN_MS
  ) {
    return
  }

  const org = await Org.findById(user.orgId, { name: 1 }).lean().exec()
  const { token } = await codeDao.createActivationCode(
    String(user._id),
    String(user.orgId),
    config.email.activationTokenTtlMinutes,
    user.email,
  )
  await sendActivationEmail({
    to: user.email,
    firstName: user.firstName,
    orgName: org?.name,
    orgId: String(user.orgId),
    userId: String(user._id),
    code: token,
  })
}

/**
 * An org administrator switched on a membership whose person never activated. That is how an administrator vouches
 * for an invited member, so the person goes live too, but only while this org is all they have: activating someone
 * else's pending account elsewhere is not this administrator's call.
 *
 * #1411 (mend 2, finding 1): the person goes live WITHOUT the password whoever registered at the address chose. Mallory,
 * an administrator of E, invited lena@x, registered at it with her own password P, and switched the membership on: the
 * person went live, unproven, with P, and Mallory signed in as Lena and took the invitations meant for her. So when the
 * address is unproven and the password is the registrant's (`registration`, or `self` on a person who never activated:
 * how a registration marked it before mend 2), in one transaction: that password goes (and its legacy copies),
 * `tokenVersion` moves, every refresh family is revoked, every on-prem credential tombstoned, and every provider link
 * dropped, verified ones too (`identity.service.ts#addressTurns`, `registrant`, #1411 mend 4). The person is then
 * mailed the activation link, and chooses their password through it (`provenByMail`), or proves the address by a
 * provider. A password an administrator set (`admin`) or the migration carried (`legacy`) is left as it is: that is how
 * an organisation's staff sign in today. Never throws: the switch-on is done.
 *
 * ⚠ #1835: the link goes to the address the membership has once all of it is written, read here: the same save may have
 * changed it. From the row as it was before, the link went to the old address, where it proves nothing, and the new one
 * got none.
 */
export async function adminActivated(member: IUser, orgId: string): Promise<void> {
  try {
    if (!member.identityId) return
    if (!(await canOrgAdminManageCredentials(member.identityId, orgId))) return
    const person = await Identity.findOne({ _id: member.identityId, isActive: false }).select('+password').exec()
    if (!person) return
    const registrants = person.emailVerified !== true && !!person.password && (person.passwordSetBy === 'registration' || person.passwordSetBy === 'self')
    const now = new Date()
    const live = await inTransaction(async session => {
      // #1411 (mend 4): the registrant's password, and every provider link, through the one function a proof uses.
      if (registrants) return addressTurns(person._id, { kind: 'registrant', passwordSetBy: person.passwordSetBy }, session, now)
      const r = await Identity.updateOne({ _id: person._id, isActive: false }, { $set: { isActive: true } }, { session }).exec()
      return r.modifiedCount > 0
    })
    if (!live) return
    forgetIdentity(person._id)
    // The address is still unproven: the link it is mailed is how its reader chooses the password (`activateMembership`).
    if (person.emailVerified === true) return
    const saved = await User.findOne({ _id: member._id, orgId, isActive: true }).exec()
    if (saved) await mailMembershipLink(saved)
  } catch (err) {
    logger.warn({ err, userId: member._id }, 'Switched on, but the person could not be made live: they open their own activation link')
  }
}

/**
 * B29: a new link of the person's kind (`issuePersonActivation`) for a person who registered through a
 * server's invitation and never opened theirs: inactive, the address not proven, and in no membership.
 * By a membership's rules: the new link ends the older one, and a request while the last link works
 * is ignored in its first minute. A person who has a membership is left to it: a waiting membership's
 * link proves the address and activates the person too, and a membership an administrator switched
 * off is not brought back by its owner asking for a link.
 */
async function resendPersonActivation(typed: string): Promise<void> {
  const address = normalizeEmail(typed)
  if (!address) return
  const person = await Identity.findOne({ email: address, isActive: false, emailVerified: { $ne: true } }).exec()
  if (!person || (await User.exists({ identityId: person._id }).exec())) return

  const latest = await AuthToken.findOne({ identityId: person._id, purpose: 'identity_activation' })
    .sort({ createdAt: -1 })
    .lean()
    .exec()
  if (
    latest &&
    latest.expiresAt.getTime() > Date.now() &&
    Date.now() - new Date(latest.createdAt).getTime() < RESEND_COOLDOWN_MS
  ) {
    return
  }

  // The invitation they registered through names the org, which sets the mail's language.
  const invite = await Invite.findOne({ origin: 'node', targetEmail: address }, { orgId: 1 }).sort({ createdAt: -1 }).lean().exec()
  const org = invite ? await Org.findById(invite.orgId).exec() : null
  await issuePersonActivation(person, org)
}

/**
 * Why a sign-in was refused. `invalid_credentials` is the ONLY answer anyone gets without the
 * password; the other two are said only to someone who has just proven it.
 */
export type LoginRefusal = 'invalid_credentials' | 'not_activated' | 'disabled' | 'ambiguous_login' | 'no_role' | 'kept_on_server'

/** B29: the cloud's copy of a membership that its server keeps, as the switch says it (`auth.controller.ts`). */
export const KEPT_ON_SERVER = 'This organization keeps your membership on its own server. Sign in there.'

/** Several people sign in with this username; the UI asks for an email or an org instead. */
export const AMBIGUOUS_LOGIN = 'Several accounts use this username. Sign in with your email address, or choose the organization.'

export class LoginRefusedError extends Error {
  constructor(readonly code: LoginRefusal, message: string) {
    super(message)
  }
}

export const INVALID_CREDENTIALS = 'Invalid credentials'

/**
 * A hash nobody knows the password to, verified when there is no real one to check.
 *
 * ⚠ S-08. `login()` returned before any hashing when the org or the user did not exist, so
 * response time alone said which usernames existed. Every path now costs exactly one argon2
 * verify. Hashed at first use with the runtime's own defaults, so the decoy costs what a real
 * hash costs.
 */
let decoyHash: Promise<string> | undefined
function decoy(): Promise<string> {
  decoyHash ??= Bun.password.hash(crypto.randomUUID())
  return decoyHash
}

/**
 * Sign in. EXACTLY ONE password verification per call, whatever the outcome (rule 1): response
 * time must not say whether an org, a username or an email exists.
 *
 * ⚠ S-08: nothing is said about the account until the password is proven. It used to answer
 * 'Organization not found', 'Account is disabled' and 'Please login with your OAuth provider'
 * before checking the password, which told anyone which orgs and accounts existed.
 */
export async function login(input: LoginInput): Promise<LoginResult> {
  return input.orgSlug ? loginToOrg({ ...input, orgSlug: input.orgSlug }) : loginAsPerson(input)
}

/**
 * The hash a password is checked against. On a master, a person's live LOCAL password (FR-20.40, set
 * on lgrai.app and delivered by the credential feed) stands in for the copy of their lgrai.app one
 * that came with the org: once they have one, the global password does not sign in here. Through the
 * tunnel it is not offered (`localAllowed: false`). Off a master, the person's own password.
 */
async function passwordHashFor(identity: IIdentity, localAllowed = true): Promise<string | undefined> {
  if (nodeRole() === 'master' && localAllowed) {
    const local: any = await LocalCredential.findOne({ identityId: identity._id, kind: 'password' }).select('+verifier tvAtSet').lean().exec()
    if (local?.verifier && local.tvAtSet === (identity.tokenVersion ?? 0)) return local.verifier
  }
  return identity.password
}

const notActivated = () =>
  new LoginRefusedError('not_activated', 'Account not activated. Check your email for the activation link.')
const invalid = () => new LoginRefusedError('invalid_credentials', INVALID_CREDENTIALS)

/** The legacy path: one org, by slug, and a username (or the address) in it. */
async function loginToOrg(input: LoginInput & { orgSlug: string }): Promise<LoginResult> {
  const org = await Org.findOne({ slug: input.orgSlug.toLowerCase() })
  let user = org ? await User.findOne({ username: input.username, orgId: org._id }) : null
  if (!user && org && input.username.includes('@')) {
    user = await User.findOne({ email: normalizeEmail(input.username), orgId: org._id }).collation({ locale: 'en', strength: 2 })
  }

  // ⚠ A linked membership signs in with its PERSON's password, never with its legacy per-org copy.
  // A merged person has no password until they choose one, and a stale copy (possibly set by an
  // admin of this org) must not be a way around that. A membership whose person is missing (a
  // per-org restore without `identities`) falls back to its own copy, so a restore never locks out.
  const identity = user?.identityId ? await Identity.findById(user.identityId).select('+password').exec() : null
  const hash = identity ? await passwordHashFor(identity, input.localAllowed) : user?.password

  const valid = await verifyPassword(input.password, hash || (await decoy()))
  if (!user || !hash || !valid) throw invalid()

  // The caller holds the password, so the account's state is theirs to know. This org switching
  // them off is the specific answer, so it comes before the person never having activated.
  if (!user.isActive && user.deactivatedAt) throw new LoginRefusedError('disabled', 'Account is disabled')
  if (!user.isActive || (identity && !identity.isActive)) throw notActivated()
  return landInOrg(user, identity, org!)
}

/** The identity path: a username or an address names a person, who lands in one of their orgs. */
async function loginAsPerson(input: LoginInput): Promise<LoginResult> {
  const candidates = await findLoginCandidates(input.username)
  if (candidates.length !== 1) {
    // Still one verification, so a name several people share costs the same as any other.
    await verifyPassword(input.password, await decoy())
    if (candidates.length > 1) throw new LoginRefusedError('ambiguous_login', AMBIGUOUS_LOGIN)
    throw invalid()
  }

  const [candidate] = candidates
  if (candidate.kind === 'user') {
    // Not linked yet (before the migration): the user signs in to its own org, as it always did.
    const { user } = candidate
    const valid = await verifyPassword(input.password, user.password || (await decoy()))
    if (!user.password || !valid) throw invalid()
    if (!user.isActive) throw notActivated() // candidates exclude the deactivated
    const org = await Org.findById(user.orgId).exec()
    if (!org) throw invalid()
    return landInOrg(user, null, org)
  }

  const { identity } = candidate
  const hash = await passwordHashFor(identity, input.localAllowed)
  const valid = await verifyPassword(input.password, hash || (await decoy()))
  if (!hash || !valid) throw invalid()
  if (!identity.isActive) throw notActivated()

  const memberships = await membershipsOf(identity._id)
  const landing = chooseLanding(identity, memberships, input.preferredOrgId)
  if (!landing) {
    await Identity.updateOne({ _id: identity._id }, { $set: { lastLoginAt: new Date() } }).exec()
    return { kind: 'choose', identity, memberships }
  }
  const org = await Org.findById(landing.user.orgId).exec()
  if (!org) throw invalid()
  return landInOrg(landing.user, identity, org, memberships)
}

/**
 * The membership's `lastLoginAt`, where this node may write it: a sign-in never fails on it.
 *
 * FR-20.4: only the org's home writes its memberships, and off that home the write guard refuses
 * this save too. An org homed on its own server is still run from lgrai.app, whose Servers page
 * is where its admin turns relays on, moves it back or asks for its address, so a NEW sign-in into
 * it must work there. It did not: the refused save turned every one into "Invalid credentials".
 * Only that refusal passes. Callers save what else they changed on `member` before this.
 */
export async function stampLastLogin(member: IUser): Promise<void> {
  member.lastLoginAt = new Date()
  try {
    await member.save()
  } catch (err) {
    if (!(err instanceof HomeElsewhereError)) throw err
  }
}

/** The session for one membership: its claims, the person's landing preference, the timestamps. Every sign-in that lands in an org goes through here (password, OAuth). */
export async function landInOrg(member: IUser, identity: IIdentity | null, org: IOrg, memberships?: Membership[]): Promise<LoginResult> {
  // FR-27 P3-2: the role decides every request, so a membership without one is told so here, not by a 403 on each page.
  // B29: without a role in an org that lives on a server, it is the copy of a membership that server keeps, and the
  // answer is the switch's (`kept_on_server`): the person signs in there.
  if (!member.roleId) {
    if (await keptOnServer(member)) throw new LoginRefusedError('kept_on_server', KEPT_ON_SERVER)
    throw new LoginRefusedError('no_role', NO_ROLE_MESSAGE)
  }
  await stampLastLogin(member)
  if (identity) {
    // The person's own sign-in into this org: where they land next time.
    await Identity.updateOne({ _id: identity._id }, { $set: { lastLoginAt: new Date(), lastOrgId: member.orgId } }).exec()
  }
  return {
    kind: 'session',
    user: await sessionFor(member, identity),
    org,
    memberships:
      memberships ??
      (identity
        ? await membershipsOf(identity._id)
        : [{ user: member, org: { id: String(org._id), name: org.name, slug: org.slug } }]),
  }
}

/** An org session for a membership: `tokenize()`, plus the person and their revocation counter. */
export async function sessionFor(member: IUser, identity?: Pick<IIdentity, '_id' | 'tokenVersion'> | null): Promise<SessionUser> {
  const claims: SessionUser = await tokenize(member)
  if (identity) {
    claims.iid = String(identity._id)
    claims.tv = identity.tokenVersion ?? 0
  }
  return claims
}

export async function tokenize(user: IUser): Promise<UserTokenized> {
  // FR-27 P3-5 (#529): the token names the person, their org and their role (`rid`/`rv`), never what the role
  // allows. Every request reads the role live (`access/live.ts#attachAccess`), and the SPA reads its grant from the
  // sign-in answer and `/auth/me`. The legacy claims (`role`, `permissions`, `areas`) are no longer issued.
  const role = await liveRoleOf({ id: String(user._id), orgId: String(user.orgId) })
  return {
    id: String(user._id),
    email: user.email,
    username: user.username,
    firstName: user.firstName,
    lastName: user.lastName,
    orgId: String(user.orgId),
    ...(user.operatorCode ? { operatorCode: user.operatorCode } : {}),
    ...(role ? { rid: String(role._id), rv: role.version ?? 1 } : {}),
  }
}
