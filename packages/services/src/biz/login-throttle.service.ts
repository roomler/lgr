import { LoginThrottle } from 'db/models'
import { config, nodeRole } from 'config'
import { BACKOFF } from './identity/local-credentials.service.js'

/**
 * S-08 — the failed-sign-in throttle for `POST /auth/login`.
 *
 * Nothing capped password attempts anywhere. Three counters close that without handing an attacker
 * an easy way to lock other people out:
 *
 *   pair:<ip>|<account>  a guesser at one address. It locks only THAT address out of THAT account,
 *                        so someone hammering your username from elsewhere does not lock you out.
 *   acct:<account>       the same account guessed from many addresses. A higher bar, and the one
 *                        that stops a botnet from getting `perAccountAndIp` tries per address.
 *   ip:<ip>              one address spraying many accounts.
 *
 * `<account>` is `orgSlug|username`, lowercased: the throttle must not be sidestepped by casing. An
 * org-less sign-in (multi-org, Phase 2) has no slug and counts as `|username`: a name several people
 * share is one target, which is what it is to a guesser.
 *
 * Only FAILURES count. A till, an import script or the e2e suite signs in hundreds of times a day
 * and must never trip it. A success clears that account's counters, but not the address's. The
 * counters live in Mongo (`login_throttles`), not in memory, because production runs more than one
 * pod and an in-memory limit is multiplied by their number.
 *
 * Each counter update is a single pipeline `updateOne`, so concurrent failures can't lose a count,
 * and a window that has lapsed resets in the same atomic step.
 */

export interface ThrottleInput {
  /** Absent on an org-less sign-in. */
  orgSlug?: string
  username: string
  /** From `clientIp()`; absent behind no proxy (local dev), and then only `acct:` applies. */
  ip?: string
}

interface Keyed {
  key: string
  max: number
}

function accountOf(input: ThrottleInput): string {
  return `${(input.orgSlug ?? '').trim().toLowerCase()}|${input.username.trim().toLowerCase()}`
}

function keysFor(input: ThrottleInput): { all: Keyed[]; account: string[] } {
  const t = config.loginThrottle
  const account = accountOf(input)
  const all: Keyed[] = [{ key: `acct:${account}`, max: t.perAccount }]
  if (input.ip) {
    all.unshift({ key: `pair:${input.ip}|${account}`, max: t.perAccountAndIp })
    all.push({ key: `ip:${input.ip}`, max: t.perIp })
  }
  // On success only the account's counters are cleared; the address keeps its record.
  const accountKeys = all.filter(k => !k.key.startsWith('ip:')).map(k => k.key)
  return { all, account: accountKeys }
}

export function loginThrottleEnabled(): boolean {
  return config.loginThrottle.enabled
}

/**
 * Seconds until this sign-in may be attempted again, or `0` when it may go ahead now.
 * Checked BEFORE the password is verified, so a locked-out guesser costs no argon2 work.
 */
export async function loginRetryAfterSeconds(input: ThrottleInput): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(keysFor(input).all.map(k => k.key))
}

/** Count one failed sign-in against every counter it belongs to. */
export async function recordLoginFailure(input: ThrottleInput): Promise<void> {
  if (!loginThrottleEnabled()) return
  // A master backs off rather than locks (FR-20.40, trap 32).
  await bump(keysFor(input).all, { backoff: nodeRole() === 'master' })
}

// ── Password-reset requests (multi-org Phase 4) ──────────────────────────────────────────────
//
// A reset request mails a link, so it is limited too: per address (no inbox gets flooded, and a
// person cannot be spammed with reset mail), and per IP (no one sprays every address). Its keys
// are its own (`reset-acct:`, `reset-ip:`): a burst of reset requests must never lock anyone out
// of SIGNING IN, and sign-in failures must never block a reset (that is how you recover).

/** Reset links one address may be sent within the window. */
const RESETS_PER_ADDRESS = 3

function resetKeys(email: string, ip?: string): Keyed[] {
  const keys: Keyed[] = [{ key: `reset-acct:${email.trim().toLowerCase()}`, max: RESETS_PER_ADDRESS }]
  if (ip) keys.push({ key: `reset-ip:${ip}`, max: config.loginThrottle.perIp })
  return keys
}

export async function passwordResetRetryAfterSeconds(email: string, ip?: string): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(resetKeys(email, ip).map(k => k.key))
}

/** Count a reset request, whether or not the address has an account (the answer is the same). */
export async function recordPasswordResetRequest(email: string, ip?: string): Promise<void> {
  if (!loginThrottleEnabled()) return
  // Locked everywhere: a lock here locks nobody out of signing in, it only stops a mail flood.
  await bump(resetKeys(email, ip), { backoff: false })
}

/**
 * #1411 (mend 5): an administrator's "Send a reset link" (`POST /org/:orgId/user/:id/reset-link`), limited in keys of its
 * own: no inbox is flooded, and the person's own "Forgot password" keeps its whole allowance.
 *
 * #1426: keyed by the ORG and the address (`reset-admin:<org>|<address>`, three in the window), under a per-address
 * ceiling above it (`reset-admin-addr:<address>`, {@link ADMIN_RESETS_PER_ADDRESS}). Keyed by the address alone, one
 * org's administrator spent the allowance of every other org's for a person they share: E's admin sent three, and X's
 * admin got 429 for Lena. The ceiling still caps what all of her orgs together mail her.
 */
export const ADMIN_RESETS_PER_ADDRESS = 10

function adminResetKeys(orgId: string, email: string): Keyed[] {
  const address = email.trim().toLowerCase()
  return [
    { key: `reset-admin:${orgId.trim().toLowerCase()}|${address}`, max: RESETS_PER_ADDRESS },
    { key: `reset-admin-addr:${address}`, max: ADMIN_RESETS_PER_ADDRESS },
  ]
}

/** The keys an administrator's reset link counts under ({@link adminResetKeys}), for the tests. */
export function adminResetKeysOf(orgId: string, email: string): string[] {
  return adminResetKeys(orgId, email).map(k => k.key)
}

export async function adminResetRetryAfterSeconds(orgId: string, email: string): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(adminResetKeys(orgId, email).map(k => k.key))
}

export async function recordAdminReset(orgId: string, email: string): Promise<void> {
  if (!loginThrottleEnabled()) return
  await bump(adminResetKeys(orgId, email), { backoff: false })
}

// ── Activation links (#1411, mend 2) ─────────────────────────────────────────────────────────
//
// `POST /auth/activate` takes a code from a mailed link. A code is 256 bits, so this is not what stops a guess (the size
// does): it stops one address hammering the route (each refused try still reads the database). Its keys are its own, so a
// burst of bad links never locks anyone out of signing in. Only refusals count, as a sign-in counts only failures.
//
// ⚠ #1411 (mend 3): every key names the ADDRESS that tries: `activate-ip:<ip>`, and `activate-pair:<ip>|<link>` as the
// sign-in's `pair:`. Never a key of the link alone (mend 2's `activate-acct:`, and a miss counter that spent the link):
// anyone who knows a person's membership id could then lock that person out of their own correct link, from addresses of
// their own, and keep them out by asking for each new link's lock again. ⚠ #1411 (mend 4): the route reads the lock only
// AFTER a code was refused, never before one: a correct code always passes, even from an address that is locked (an
// office's NAT where someone else mistyped). With no client address (no proxy, local dev) nothing is counted.

function activationKeys(id: string, ip?: string): Keyed[] {
  if (!ip) return []
  return [
    { key: `activate-pair:${ip}|${id.trim().toLowerCase()}`, max: config.loginThrottle.perAccountAndIp },
    { key: `activate-ip:${ip}`, max: config.loginThrottle.perIp },
  ]
}

/** The keys a refused activation of this link (`id`) from `ip` counts under: each names the address (mend 3). */
export function activationKeysOf(id: string, ip?: string): string[] {
  return activationKeys(id, ip).map(k => k.key)
}

/** Seconds until an activation for this membership or person (`id`) may be tried again from `ip`, or `0`. */
export async function activationRetryAfterSeconds(id: string, ip?: string): Promise<number> {
  const keys = activationKeys(id, ip)
  if (!loginThrottleEnabled() || !keys.length) return 0
  return lockedFor(keys.map(k => k.key))
}

/** Count one refused activation (a link that is wrong, expired, used or proves nothing). */
export async function recordActivationFailure(id: string, ip?: string): Promise<void> {
  const keys = activationKeys(id, ip)
  if (!loginThrottleEnabled() || !keys.length) return
  await bump(keys, { backoff: false })
}

// ── Activation resends and invitation mails (#1411, mend 4) ─────────────────────────────────
//
// `POST /auth/activate/resend` mails a link, as a reset request does, and is limited the same way: per address (no inbox
// flooded) and per IP (no one sprays every address), in keys of its own. `POST /auth/invitations/:id/mail` mails an
// invitation pinned to the signed-in person's address again: per invitation and per IP.

function resendKeys(email: string, ip?: string): Keyed[] {
  const keys: Keyed[] = [{ key: `resend-acct:${email.trim().toLowerCase()}`, max: RESETS_PER_ADDRESS }]
  if (ip) keys.push({ key: `resend-ip:${ip}`, max: config.loginThrottle.perIp })
  return keys
}

export async function activationResendRetryAfterSeconds(email: string, ip?: string): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(resendKeys(email, ip).map(k => k.key))
}

/** Count a resend request, whether or not the address waits for a link (the answer is the same). */
export async function recordActivationResend(email: string, ip?: string): Promise<void> {
  if (!loginThrottleEnabled()) return
  await bump(resendKeys(email, ip), { backoff: false })
}

/**
 * #1411 (mend 5, N1): keyed by the invitation AND the person asking (`invite-mail:<invite>|<person>`), and counted only for
 * a mail that went out (`auth.controller.ts`): a stranger's posts for an invitation that is not theirs mail nothing,
 * count nothing, and so never throttle its owner.
 */
function inviteMailKeys(inviteId: string, identityId: string, ip?: string): Keyed[] {
  const keys: Keyed[] = [{ key: `invite-mail:${inviteId.trim().toLowerCase()}|${identityId.trim().toLowerCase()}`, max: RESETS_PER_ADDRESS }]
  if (ip) keys.push({ key: `invite-mail-ip:${ip}`, max: config.loginThrottle.perIp })
  return keys
}

/** The keys a mailed invitation counts under ({@link inviteMailKeys}), for the tests. */
export function inviteMailKeysOf(inviteId: string, identityId: string, ip?: string): string[] {
  return inviteMailKeys(inviteId, identityId, ip).map(k => k.key)
}

export async function inviteMailRetryAfterSeconds(inviteId: string, identityId: string, ip?: string): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(inviteMailKeys(inviteId, identityId, ip).map(k => k.key))
}

export async function recordInviteMail(inviteId: string, identityId: string, ip?: string): Promise<void> {
  if (!loginThrottleEnabled()) return
  await bump(inviteMailKeys(inviteId, identityId, ip), { backoff: false })
}

/**
 * #1426: "Add now" for a coworker whose address nothing proved mails them an invitation (`account.service.ts#
 * inviteToConfirm`), and every click mailed. Limited as the invitation's own mail is: per invitation and actor
 * (`add-now:<invite>|<actor>`, three in the window), and #1430 (mend 1, F6) per org and address
 * (`add-now-org:<org>|<address>`, {@link ADD_NOW_PER_ORG}), under a higher per-address ceiling (`add-now-addr:<address>`,
 * {@link ADD_NOW_PER_ADDRESS}). Keyed by the address alone under the org's (review 1's F6: ten), one org's administrators
 * spent it and every other org's "Add now" for the coworker answered 429; now one org reaches only its own five, and only
 * four orgs together reach the ceiling. Counted only for a mail that went out. Before the invitation exists (the first
 * click for an address and role) its key is not read.
 */
export const ADD_NOW_PER_ORG = 5
export const ADD_NOW_PER_ADDRESS = 20

function addNowKeys(orgId: string, inviteId: string | null, actor: string, email: string): Keyed[] {
  const address = email.trim().toLowerCase()
  const keys: Keyed[] = [
    { key: `add-now-org:${orgId.trim().toLowerCase()}|${address}`, max: ADD_NOW_PER_ORG },
    { key: `add-now-addr:${address}`, max: ADD_NOW_PER_ADDRESS },
  ]
  if (inviteId) keys.unshift({ key: `add-now:${inviteId.trim().toLowerCase()}|${actor.trim().toLowerCase()}`, max: RESETS_PER_ADDRESS })
  return keys
}

/** The keys an "Add now" mail counts under ({@link addNowKeys}), for the tests. */
export function addNowKeysOf(orgId: string, inviteId: string | null, actor: string, email: string): string[] {
  return addNowKeys(orgId, inviteId, actor, email).map(k => k.key)
}

export async function addNowRetryAfterSeconds(orgId: string, inviteId: string | null, actor: string, email: string): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(addNowKeys(orgId, inviteId, actor, email).map(k => k.key))
}

export async function recordAddNowMail(orgId: string, inviteId: string, actor: string, email: string): Promise<void> {
  if (!loginThrottleEnabled()) return
  await bump(addNowKeys(orgId, inviteId, actor, email), { backoff: false })
}

// ── A person's change of their own address (#1426) ──────────────────────────────────────────
//
// `POST /auth/email` mails a code to the NEW address. Limited per person (`email-change:<person>`, every request that
// proved the password counted, so a session cannot spray addresses) and per new address AND person
// (`email-change-addr:<address>|<person>`), whether or not the address is taken: the answer, and what is counted, are the
// same either way. #1430 (mend 1, F5): never by the address alone (review 1: a stranger's three requests for an address
// held its owner's move to it for the window); what all of a client's people mail is capped per IP
// (`email-change-ip:<ip>`) instead.

export const EMAIL_CHANGES_PER_PERSON = 5

function emailChangeKeys(identityId: string, email: string, ip?: string): Keyed[] {
  const person = identityId.trim().toLowerCase()
  const keys: Keyed[] = [
    { key: `email-change:${person}`, max: EMAIL_CHANGES_PER_PERSON },
    { key: `email-change-addr:${email.trim().toLowerCase()}|${person}`, max: RESETS_PER_ADDRESS },
  ]
  if (ip) keys.push({ key: `email-change-ip:${ip}`, max: config.loginThrottle.perIp })
  return keys
}

/** The keys a change of address counts under ({@link emailChangeKeys}), for the tests. */
export function emailChangeKeysOf(identityId: string, email: string, ip?: string): string[] {
  return emailChangeKeys(identityId, email, ip).map(k => k.key)
}

export async function emailChangeRetryAfterSeconds(identityId: string, email: string, ip?: string): Promise<number> {
  if (!loginThrottleEnabled()) return 0
  return lockedFor(emailChangeKeys(identityId, email, ip).map(k => k.key))
}

export async function recordEmailChange(identityId: string, email: string, ip?: string): Promise<void> {
  if (!loginThrottleEnabled()) return
  await bump(emailChangeKeys(identityId, email, ip), { backoff: false })
}

// ── The counters ────────────────────────────────────────────────────────────────────────────

/** Seconds until every one of `keys` is unlocked; `0` when none is locked. */
async function lockedFor(keys: string[]): Promise<number> {
  const now = new Date()
  const locked = await LoginThrottle.find({ key: { $in: keys }, lockedUntil: { $gt: now } })
    .select({ lockedUntil: 1 })
    .lean()
    .exec()
  if (!locked.length) return 0
  const until = Math.max(...locked.map(l => new Date(l.lockedUntil!).getTime()))
  return Math.max(1, Math.ceil((until - now.getTime()) / 1000))
}

/** One event against each counter; a counter reaching its `max` locks its key, or backs it off. */
async function bump(keyed: Keyed[], opts: { backoff: boolean }): Promise<void> {
  const { windowMs, lockMs } = config.loginThrottle
  const now = new Date()
  const windowCutoff = new Date(now.getTime() - windowMs)
  const lockUntil = new Date(now.getTime() + lockMs)

  await Promise.all(
    keyed.map(async ({ key, max }) => {
      const lapsed = { $or: [{ $eq: [{ $ifNull: ['$windowStart', null] }, null] }, { $lt: ['$windowStart', windowCutoff] }] }
      const apply = () => LoginThrottle.collection.updateOne(
        { key },
        [
          {
            $set: {
              key,
              failures: { $cond: [lapsed, 1, { $add: [{ $ifNull: ['$failures', 0] }, 1] }] },
              windowStart: { $cond: [lapsed, now, '$windowStart'] },
              updatedAt: now,
            },
          },
          opts.backoff
            // FR-20.40, trap 32: on a master the password is the person's LOCAL credential, and a
            // lock lets anyone at a till lock the shop's admin out for the length of an outage. So
            // a counter at its limit backs off instead: the PIN's curve, 1 s doubling to 60 s.
            ? {
              $set: {
                lockedUntil: {
                  $cond: [
                    { $gte: ['$failures', max] },
                    {
                      $add: [now, {
                        $min: [BACKOFF.maxMs, { $multiply: [BACKOFF.firstMs, { $pow: [2, { $subtract: ['$failures', max] }] }] }],
                      }],
                    },
                    { $ifNull: ['$lockedUntil', null] },
                  ],
                },
              },
            }
            // Reaching the limit locks the key; a lock already running is left as it is.
            : {
              $set: {
                lockedUntil: {
                  $cond: [
                    { $and: [{ $gte: ['$failures', max] }, { $not: [{ $gt: [{ $ifNull: ['$lockedUntil', null] }, now] }] }] },
                    lockUntil,
                    { $ifNull: ['$lockedUntil', null] },
                  ],
                },
              },
            },
        ],
        { upsert: true },
      )
      try {
        await apply()
      } catch (err: any) {
        // Two first failures for the same new key can both try to INSERT it; one loses on the
        // unique index. The document exists now, so the retry takes the update path.
        if (err?.code !== 11000) throw err
        await apply()
      }
    }),
  )
}

/** A successful sign-in: forget this account's failures (the address keeps its record). */
export async function clearLoginFailures(input: ThrottleInput): Promise<void> {
  if (!loginThrottleEnabled()) return
  await LoginThrottle.deleteMany({ key: { $in: keysFor(input).account } }).exec()
}
