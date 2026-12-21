/**
 * A person's PIN for this master (FR-20.40, plan step P1-5).
 *
 * ⚠ SERVER-ONLY, and master-only: `local_credentials` is node state. On global every entry point
 * throws `not_master`, which the routes answer as 404.
 *
 * Signing in is "operator code + PIN" in the org of the desktop that asks. The operator code
 * names the membership (it is unique per org, and printed on every fiscal receipt, so it is no
 * secret). The PIN proves it.
 *
 * - **No lockout (trap 32).** Failures slow the next attempt down, per person (persisted) and per
 *   desktop (this process), and never stop it. A PIN that locked after five tries would let anyone
 *   at a till lock every operator out for the length of an outage.
 * - **One argon2 verify per attempt, whatever the outcome**, as `login()` does (S-08): no code,
 *   no PIN or an invalidated PIN all cost a decoy verify, so response time says nothing.
 * - **Invalidated by the person's `tokenVersion`.** A password change or a sign-out everywhere bumps
 *   it, and the next sign-in at the till must then use the password and set a PIN again.
 */
import { mongoose } from 'db/connection'
import { Identity, LocalCredential, NodeState, User, type IIdentity, type IUser } from 'db/models'
import { nodeRole } from 'config'
import { isLinkedMaster } from '../node/link.js'
import { endPinFamiliesOf } from './refresh-scope.js'
import { verifyPassword } from './session.service.js'

export class LocalCredentialError extends Error {
  constructor(
    readonly code: 'not_master' | 'invalid_pin' | 'pin_not_set' | 'pin_backoff' | 'pin_rule' | 'wrong_password',
    readonly statusCode: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}

function requireMaster(): void {
  if (nodeRole() !== 'master') throw new LocalCredentialError('not_master', 404, 'Not found.')
}

// ── The rule a PIN must meet ────────────────────────────────────────────────────────────────

export const PIN_MIN = 6
export const PIN_MAX = 12

/** Why this PIN may not be set, or null. Digits only, 6–12, and not one a person guesses first. */
export function pinRuleViolation(pin: string): string | null {
  if (!/^\d+$/.test(pin)) return 'A PIN is digits only.'
  if (pin.length < PIN_MIN || pin.length > PIN_MAX) return `A PIN has ${PIN_MIN} to ${PIN_MAX} digits.`
  if (/^(\d)\1+$/.test(pin)) return 'A PIN may not repeat one digit.'
  const steps = [...pin].slice(1).map((d, i) => Number(d) - Number(pin[i]))
  if (steps.every(s => s === 1) || steps.every(s => s === -1)) return 'A PIN may not be a run of digits.'
  return null
}

// ── Backoff, never a lockout ────────────────────────────────────────────────────────────────

/** Free tries before the first delay, the first delay, and the most it ever grows to. */
export const BACKOFF = { free: 3, firstMs: 1_000, maxMs: 60_000 } as const

/** How long the next attempt waits after this many consecutive failures. */
export function backoffDelayMs(failures: number): number {
  if (failures <= BACKOFF.free) return 0
  return Math.min(BACKOFF.maxMs, BACKOFF.firstMs * 2 ** (failures - BACKOFF.free - 1))
}

/** A streak older than this is forgotten: an old run of typos does not slow a later shift down. */
const STREAK_TTL_MS = 60 * 60_000

interface Streak { failures: number; nextAttemptAt: number; lastFailureAt: number }
const desktopStreaks = new Map<string, Streak>()
const DESKTOP_STREAKS_MAX = 10_000

function streakOf(desktopId: string, now: number): Streak | undefined {
  const s = desktopStreaks.get(desktopId)
  if (s && now - s.lastFailureAt > STREAK_TTL_MS) {
    desktopStreaks.delete(desktopId)
    return undefined
  }
  return s
}

function failDesktop(desktopId: string | undefined, now: number): void {
  if (!desktopId) return
  if (desktopStreaks.size >= DESKTOP_STREAKS_MAX) desktopStreaks.clear()
  const failures = (streakOf(desktopId, now)?.failures ?? 0) + 1
  desktopStreaks.set(desktopId, { failures, nextAttemptAt: now + backoffDelayMs(failures), lastFailureAt: now })
}

/** For tests: forget every desktop's streak. */
export function forgetDesktopStreaks(): void {
  desktopStreaks.clear()
}

const backoff = (until: number, now: number) =>
  new LocalCredentialError('pin_backoff', 429, 'Too many wrong PINs: wait a moment and try again.', Math.max(1, Math.ceil((until - now) / 1000)))

// ── One verify per attempt ──────────────────────────────────────────────────────────────────

let decoyHash: Promise<string> | undefined
function decoy(): Promise<string> {
  decoyHash ??= Bun.password.hash(crypto.randomUUID())
  return decoyHash
}

// ── Setting and removing ────────────────────────────────────────────────────────────────────

/**
 * Set or change the signed-in person's PIN, proving their password (FR-20.40): their LOCAL password
 * when they have a live one (P2-4c), which is the password that signs in here; otherwise the copy of
 * their lgrai.app one.
 *
 * Every till's PIN session of the person stops refreshing (2026-12): their PIN families end here, and
 * a family begun on the old PIN would be refused anyway (`hasPin` with its `pinSetAt`).
 *
 * B39 (FR-20.40): on a linked server it goes up to lgrai.app at the next round, sealed
 * (`onprem-credentials.service.ts#credentialUpPass`): no `source` and no `upAt` is what says so. ⚠ Only a PIN is set
 * here. A local PASSWORD on a linked server is lgrai.app's to set and its feed's to write; no route here sets one, and
 * lgrai.app refuses one sent up (`password_from_cloud`).
 */
export async function setPin(identityId: string, password: string, pin: string): Promise<void> {
  requireMaster()
  const [identity, local] = await Promise.all([
    Identity.findById(identityId).select('+password tokenVersion isActive').exec(),
    LocalCredential.findOne({ identityId, kind: 'password' }).select('+verifier tvAtSet').lean().exec(),
  ])
  const hash = identity && (local as any)?.verifier && (local as any).tvAtSet === (identity.tokenVersion ?? 0)
    ? (local as any).verifier as string
    : identity?.password
  // One verify whatever happens, so this answers the same for a missing person.
  const ok = await verifyPassword(password, hash || await decoy())
  if (!identity || identity.isActive === false || !hash || !ok) {
    throw new LocalCredentialError('wrong_password', 403, 'That is not your password.')
  }
  const violation = pinRuleViolation(pin)
  if (violation) throw new LocalCredentialError('pin_rule', 422, violation)
  const verifier = await Bun.password.hash(pin, { algorithm: 'argon2id' })
  await LocalCredential.updateOne(
    { identityId: identity._id, kind: 'pin' },
    // ⚠ Set HERE now, even over one lgrai.app delivered: the credential feed must never remove it.
    // Over a tombstone too (mend 3): its removal still goes up, and this PIN, newer, wins over it there.
    { $set: { verifier, tvAtSet: identity.tokenVersion ?? 0, failures: 0, setAt: new Date() }, $unset: { nextAttemptAt: 1, source: 1, forOrgId: 1, upAt: 1, upRefused: 1, removedAt: 1, holdUntil: 1 } },
    { upsert: true },
  ).exec()
  // Mend 2 (ruling 3): a PIN set here again is no longer one lgrai.app removed.
  await forgetRemovedThere(identity._id)
  await endPinFamiliesOf(identity._id)
}

/**
 * Remove the person's PIN here. Their tills' PIN sessions stop refreshing, as `setPin` says. B39: on a linked server it
 * is removed on lgrai.app too, at the next round (`onprem-credentials.service.ts#credentialUpPass`), or its feed would
 * deliver it back; until then the feed does not apply it (`applyCredentialChanges`).
 *
 * ⚠ Mend 1 (ruling 1a): ALWAYS while linked, not only for a PIN lgrai.app is known to hold. One whose answer was lost on
 * the way (lgrai.app took it, `upAt` never came) would otherwise come back with the next feed pass. A removal of a PIN
 * lgrai.app never held costs it nothing (`kept_newer`).
 *
 * ⚠ Mend 2 (ruling 4): the PIN is removed and its removal queued in ONE transaction: a removal made here and never
 * queued would come back with the feed's next full pass.
 *
 * ⚠ Mend 3: while linked the PIN stays a TOMBSTONE until lgrai.app has answered its removal (`removedAt`, `holdUntil`,
 * no verifier): the credential feed's write refuses, in its own filter, a PIN at or before `holdUntil`, so a page applied
 * while this removal is made cannot bring the PIN back. The removal names the PIN it removes (`setAt`, and `clock:
 * 'lgrai'` when that `setAt` is lgrai.app's own: a PIN it delivered, or one whose time it answered).
 */
export async function removePin(identityId: string): Promise<void> {
  requireMaster()
  const linked = isLinkedMaster()
  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      const gone: any = await LocalCredential.findOne({ identityId, kind: 'pin', removedAt: { $exists: false } }, { setAt: 1, source: 1, upAt: 1, upRefused: 1 }, { session }).lean().exec()
      if (!gone) return
      if (!linked) {
        await LocalCredential.deleteOne({ _id: gone._id }, { session }).exec()
        return
      }
      const at = new Date()
      const setAt = new Date(gone.setAt)
      const onLgraiClock = gone.source === 'lgrai' || (!gone.upRefused && !!gone.upAt && new Date(gone.upAt).getTime() === setAt.getTime())
      await LocalCredential.updateOne(
        { _id: gone._id, setAt: gone.setAt, removedAt: { $exists: false } },
        {
          $set: { removedAt: at, holdUntil: new Date(Math.max(setAt.getTime(), at.getTime()) + UP_HOLD_MS), failures: 0 },
          $unset: { verifier: 1, source: 1, forOrgId: 1, upAt: 1, upRefused: 1, nextAttemptAt: 1 },
        },
        { session },
      ).exec()
      await queueRemoval({ iid: String(identityId), setAt: setAt.toISOString(), at: at.toISOString(), ...(onLgraiClock ? { clock: 'lgrai' as const } : {}) }, session)
    })
  } finally {
    await session.endSession()
  }
  await forgetRemovedThere(identityId)
  await endPinFamiliesOf(identityId)
}

/**
 * Mend 2 (ruling 5): the removal queue keeps ONE entry per person, the one of the newest PIN (`setAt`; a tie goes to the
 * later removal), and no cap drops one: it holds at most one entry per person of this server. In one update, so that two
 * removals at once never leave two entries, nor none.
 */
export async function queueRemoval(removal: UpRemoval, session?: mongoose.ClientSession): Promise<void> {
  const rs = { $ifNull: ['$value.removals', []] }
  await NodeState.updateOne(
    { _id: CREDENTIAL_UP_STATE },
    [{
      $set: {
        'value.removals': {
          $cond: [
            { $anyElementTrue: [{ $map: { input: rs, as: 'r', in: { $and: [{ $eq: ['$$r.iid', removal.iid] }, { $gt: ['$$r.setAt', removal.setAt] }] } } }] },
            rs,
            { $concatArrays: [{ $filter: { input: rs, as: 'r', cond: { $ne: ['$$r.iid', removal.iid] } } }, [{ $literal: removal }]] },
          ],
        },
      },
    }],
    { upsert: true, session },
  ).exec()
}

/** Mend 2 (ruling 3): the person's PIN set here was removed on lgrai.app by a newer act, which the PIN card says. */
export async function sayRemovedThere(identityId: unknown, setAt: Date): Promise<void> {
  await NodeState.updateOne({ _id: CREDENTIAL_UP_STATE }, { $set: { [`value.removedThere.${String(identityId)}`]: setAt } }, { upsert: true }).exec()
}

async function forgetRemovedThere(identityId: unknown): Promise<void> {
  await NodeState.updateOne({ _id: CREDENTIAL_UP_STATE }, { $unset: { [`value.removedThere.${String(identityId)}`]: 1 } }).exec()
}

// ── What lgrai.app holds of it (B39) ────────────────────────────────────────────────────────

/** `NodeState` of the round that sends PINs set here up to lgrai.app: what it last learnt, and the removals to tell. */
export const CREDENTIAL_UP_STATE = 'credential-up'
/**
 * A removal to tell lgrai.app: `setAt`, the PIN's (what the feed's skip compares, `applyCredentialChanges`); `at`, when it
 * was removed here, by this server's clock: what goes up (mend 2, ruling 2: lgrai.app shifts it by the clocks' offset, and
 * the newest act wins). An entry queued before mend 2 has no `at`, and its `setAt` stands in. Mend 3 (ruling 2): the
 * removal NAMES the PIN it removes: its `setAt` goes up beside `at` (`pinSetAt`), with `clock: 'lgrai'` when that time is
 * lgrai.app's own (a PIN it delivered, or one whose time it answered), so that lgrai.app removes that very PIN whatever
 * the transit and the clocks did.
 */
export interface UpRemoval { iid: string; setAt: string; at?: string; clock?: 'lgrai' }

/**
 * B39: how far a server's clock may be from lgrai.app's, either way (mend 2, ruling 2; `clock_skew` past it), and the up
 * request's deadline, which bounds the one-way delay inside the offset lgrai.app measures (mend 3, ruling 4: no NTP).
 */
export const UP_CLOCK_SKEW_MS = 5 * 60_000
export const UP_DEADLINE_MS = 20_000
/** Mend 3: how long past its PIN (or its own time) a tombstone holds back a PIN lgrai.app delivers, until answered. */
export const UP_HOLD_MS = UP_CLOCK_SKEW_MS + UP_DEADLINE_MS

/**
 * Whether lgrai.app holds the person's PIN, so that a replacement server receives it (B39): `held`; `pending` until the
 * next round; `cloud_too_old` while lgrai.app has no route for it (it works on this server only); `refused` when
 * lgrai.app would not take it; `not_linked` on a server no lgrai.app links to. Null without a PIN. Mend 1:
 * `cloud_newer` when lgrai.app holds a newer PIN of the person (ruling 6: the feed brings it, and it replaces this one);
 * `clock_ahead` when this server's clock was too far ahead of lgrai.app's for it to take the PIN (ruling 3). Mend 2:
 * `clock_ahead` / `clock_behind` while lgrai.app refuses this server's rounds, its clock more than five minutes off
 * (ruling 2, `clock_skew`); `removed_on_lgrai`, with no PIN here, when lgrai.app answered that the person removed it there
 * after this one was set, so that the server removed it too (ruling 3: the newest act wins).
 */
export type PinCloud = 'held' | 'pending' | 'cloud_too_old' | 'refused' | 'cloud_newer' | 'clock_ahead' | 'clock_behind' | 'removed_on_lgrai' | 'not_linked'
const SAID_FOR: Record<string, PinCloud> = { kept_newer: 'cloud_newer', future_set_at: 'clock_ahead', removed: 'removed_on_lgrai' }

export async function pinCloudOf(identityId: string): Promise<PinCloud | null> {
  requireMaster()
  const cred: any = await LocalCredential.findOne({ identityId, kind: 'pin', removedAt: { $exists: false } }, { setAt: 1, source: 1, upAt: 1, upRefused: 1 }).lean().exec()
  const state: any = (await NodeState.findById(CREDENTIAL_UP_STATE, { 'value.cloud': 1, 'value.code': 1, 'value.skew': 1, [`value.removedThere.${String(identityId)}`]: 1 }).lean().exec())?.value
  if (!cred) return state?.removedThere?.[String(identityId)] && isLinkedMaster() ? SAID_FOR.removed! : null
  if (!isLinkedMaster()) return 'not_linked'
  if (cred.source === 'lgrai') return 'held'
  if (cred.upAt && new Date(cred.upAt).getTime() === new Date(cred.setAt).getTime()) return cred.upRefused ? SAID_FOR[cred.upRefused] ?? 'refused' : 'held'
  if (state?.cloud === 'refused' && state.code === 'clock_skew') return state.skew === 'ahead' ? 'clock_ahead' : 'clock_behind'
  return state?.cloud === 'cloud_too_old' ? 'cloud_too_old' : 'pending'
}

/**
 * Whether the person has a PIN that still works here. With `setAt`, whether it is the very PIN set
 * then: a PIN family's question at every refresh (2026-12), which a PIN set again since answers no,
 * whichever way it came (`setPin` here, or the credential feed from lgrai.app).
 */
export async function hasPin(identityId: string, setAt?: Date): Promise<boolean> {
  requireMaster()
  const [cred, identity] = await Promise.all([
    LocalCredential.findOne({ identityId, kind: 'pin', removedAt: { $exists: false } }, { tvAtSet: 1, setAt: 1 }).lean().exec(),
    Identity.findById(identityId, { tokenVersion: 1 }).lean().exec(),
  ])
  if (!cred || !identity || cred.tvAtSet !== (identity.tokenVersion ?? 0)) return false
  return !setAt || cred.setAt?.getTime() === setAt.getTime()
}

// ── Signing in ──────────────────────────────────────────────────────────────────────────────

export interface PinSignIn {
  orgId: string
  operatorCode: string
  pin: string
  /** The paired desktop that asks; undefined on the console. */
  desktopId?: string
  now?: number
}

/**
 * The membership and the person a correct PIN proves, and when that PIN was set (what a PIN family
 * begins on: `refresh-scope.ts`). Throws `LocalCredentialError` otherwise.
 */
export async function pinSignIn(req: PinSignIn): Promise<{ user: IUser; identity: IIdentity; pinSetAt: Date }> {
  requireMaster()
  const now = req.now ?? Date.now()

  const desk = req.desktopId ? streakOf(req.desktopId, now) : undefined
  if (desk && now < desk.nextAttemptAt) throw backoff(desk.nextAttemptAt, now)

  const user = /^\d{1,8}$/.test(req.operatorCode)
    ? await User.findOne({ orgId: req.orgId, operatorCode: req.operatorCode, isActive: { $ne: false } }).exec()
    : null
  const identity = user?.identityId ? await Identity.findById(user.identityId).exec() : null
  const cred = identity
    ? await LocalCredential.findOne({ identityId: identity._id, kind: 'pin', removedAt: { $exists: false } }).select('+verifier').exec()
    : null

  // The person's own streak is checked before the verify, so a waiting attempt costs nothing.
  if (cred?.nextAttemptAt && now < cred.nextAttemptAt.getTime()) throw backoff(cred.nextAttemptAt.getTime(), now)

  const live = !!identity && identity.isActive !== false && !!cred && cred.tvAtSet === (identity.tokenVersion ?? 0)
  const ok = await verifyPassword(req.pin, live ? cred!.verifier : await decoy())

  if (!user || !identity || identity.isActive === false) {
    failDesktop(req.desktopId, now)
    throw new LocalCredentialError('invalid_pin', 401, 'That operator code and PIN do not match.')
  }
  if (!live) {
    failDesktop(req.desktopId, now)
    // Said plainly: the operator is at the till, and only their password can set a PIN again.
    throw new LocalCredentialError('pin_not_set', 401, 'This operator has no PIN here yet, or it was reset: sign in with your password and set one.')
  }
  if (!ok) {
    failDesktop(req.desktopId, now)
    const failures = cred!.failures + 1
    const delay = backoffDelayMs(failures)
    await LocalCredential.updateOne(
      { _id: cred!._id },
      { $set: { failures, ...(delay ? { nextAttemptAt: new Date(now + delay) } : {}) } },
    ).exec()
    throw new LocalCredentialError('invalid_pin', 401, 'That operator code and PIN do not match.', delay ? Math.ceil(delay / 1000) : undefined)
  }

  if (cred!.failures || cred!.nextAttemptAt) {
    await LocalCredential.updateOne({ _id: cred!._id }, { $set: { failures: 0 }, $unset: { nextAttemptAt: 1 } }).exec()
  }
  if (req.desktopId) desktopStreaks.delete(req.desktopId)
  return { user, identity, pinSetAt: cred!.setAt }
}
