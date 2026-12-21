import { OnpremCredential, OrgHome, ServerNode, type OnpremCredentialKind } from 'db/models'
import { UP_CLOCK_SKEW_MS, UP_DEADLINE_MS } from './local-credentials.service.js'
import type { CredentialChange, UpResult } from './onprem-credentials.service.js'

/**
 * Global: a person's ONE register of on-prem credentials (FR-20.40, B39), split from `onprem-credentials.service.ts`.
 *
 * ⚠ Mend 4 (ruling 1): **the register is the PERSON's, with no topology.** A server keeps ONE credential of a person per
 * kind, whichever of its orgs delivered it; a person may sit in orgs on several servers, and one org may be on two active
 * servers during a replacement. So the register is EVERY server-relevant row of the person and kind: the row of every org
 * that a server node holds (`ServerNode.orgIds`, whatever the node's status) or whose home is a server node (`OrgHome.home`
 * is not `global`, whatever its state). Mend 3 read only "the org and the orgs sharing an ACTIVE server with it", and the
 * fourth review's P11 (S1 {A, B}, S2 {B, C}) showed a removal for A that left C's row, which S2's feed delivered back.
 * Every decision about a credential a server holds is made against this register:
 * - a set on the account page writes its org's row, newer than every act of the person (`max(now, newest + 1 ms)`);
 * - a PIN a server sends up (`receiveOne`) is judged against it.
 *
 * ⚠ Mend 5 (ruling 1, the fifth review's P13b): **a removal takes EVERY live row of the person and kind**, the rows of an
 * org no server holds today included (`every`): such a row is still the person's credential, and the org comes back to a
 * server (a move to one, a server registered for it again), whose feed then delivered the removed PIN back to its till.
 * ⚠ Mend 6 (ruling 1, the sixth review's rv6): **only a server the person is tied to removes**, one holding an org of
 * which the person has a membership in ANY state (`receiveOne` refuses any other `not_a_member` before it calls
 * `removeOne`): a removal reaching every org of the person is the person's own act, at a till of theirs, never a
 * server's over a stranger. Only the judging of a PIN sent up reads the register's rows alone; its "a removal wins"
 * reads every row's `removedAt` (mend 6, ruling 3).
 */

/** One row of a person's register, as `personPinState` reads it. */
export interface RegisterRow { _id: unknown; orgId: unknown; setAt: Date; removedAt?: Date; srcSetAt?: Date; tvAtSet?: number }

export interface PersonRegister {
  /** The register's rows: of the orgs a server holds or is home of, and the org of the act. */
  rows: RegisterRow[]
  /** Every row of the person and kind, whatever its org: what a removal takes (mend 5, ruling 1). */
  every: RegisterRow[]
  /** Of the register's rows, the newest `setAt` of a live row (`-Infinity` for none). */
  live: number
  /**
   * The newest `removedAt` of EVERY row of the person and kind (`-Infinity` for none). ⚠ Mend 6 (ruling 3): over `every`,
   * as a removal takes `every`: a removal whose rows are all of orgs no server holds today is still the person's newest
   * act, and a PIN sent up from before it is refused `removed`.
   */
  removed: number
  /** The person's newest act of any row (`every`): a set or a removal on the account page is dated after it. */
  newest: number
}

/**
 * ⚠ ONE predicate (mend 5, ruling 3, the fifth review's P15): the credential feed delivers row `r` to server `node` LIVE,
 * sealed, exactly when this holds (`credentialChangesFor`, which also needs the verifier it seals). `kept_newer` counts a
 * newer row only when it holds, because that answer promises that the feed brings that row and the server's own PIN
 * yields to it: counted for a row the feed delivers DEAD (a membership ended, a version moved), the server's PIN yielded
 * to nothing and was lost. `isMember`: the person holds an active membership of that org.
 */
export function feedDeliversLive(
  node: { orgIds?: readonly unknown[] },
  r: { orgId: unknown; removedAt?: unknown; tvAtSet?: number },
  person: { tokenVersion?: number; isActive?: boolean } | null | undefined,
  isMember: (orgId: string) => boolean,
): boolean {
  const org = String(r.orgId)
  return !r.removedAt && !!person && person.isActive !== false && (person.tokenVersion ?? 0) === (r.tvAtSet ?? 0)
    && isMember(org) && (node.orgIds ?? []).some(o => String(o) === org)
}

const time = (d: unknown) => (d ? new Date(d as Date).getTime() : Number.NaN)

/** Of `orgIds`, those a server node holds (any status) or whose home is a server node (any state). */
async function serverOrgsOf(orgIds: readonly string[]): Promise<Set<string>> {
  if (!orgIds.length) return new Set()
  const [held, homed] = await Promise.all([
    ServerNode.distinct('orgIds', { orgIds: { $in: orgIds } }).exec(),
    OrgHome.distinct('orgId', { orgId: { $in: orgIds }, home: { $ne: 'global' } }).exec(),
  ])
  const wanted = new Set(orgIds)
  return new Set([...held, ...homed].map(String).filter(o => wanted.has(o)))
}

/**
 * The person's register of `kind` (above). `orgId`: the org of the act being judged, in the register whatever its servers
 * say (a set on the account page needs an active server of it; a PIN from a server, that server as its home).
 */
export async function personPinState(identityId: string, kind: OnpremCredentialKind, orgId?: string): Promise<PersonRegister> {
  const all = await OnpremCredential.find({ identityId, kind }, { orgId: 1, setAt: 1, removedAt: 1, srcSetAt: 1, tvAtSet: 1 }).lean<RegisterRow[]>()
  const orgs = [...new Set(all.map(r => String(r.orgId)))]
  const inside = await serverOrgsOf(orgs)
  if (orgId) inside.add(orgId)
  const rows = all.filter(r => inside.has(String(r.orgId)))
  const newestOf = (of: readonly RegisterRow[]) => {
    let live = -Infinity
    let removed = -Infinity
    for (const r of of) {
      if (r.removedAt) removed = Math.max(removed, time(r.removedAt))
      else live = Math.max(live, time(r.setAt))
    }
    return { live, removed }
  }
  const { live } = newestOf(rows)
  const any = newestOf(all)
  return { rows, every: all, live, removed: any.removed, newest: Math.max(any.live, any.removed) }
}

/**
 * Global: the account page removes the person's credential of `kind`: EVERY live row of the person and kind, whatever its
 * org (mend 5, ruling 1), at the person's newest act. True when one was live.
 */
export async function removeFromRegister(identityId: string, kind: OnpremCredentialKind): Promise<boolean> {
  const register = await personPinState(identityId, kind)
  // No org filter: a row written since the read goes too, and a row of an org no server holds today.
  const r = await OnpremCredential.updateMany(
    { identityId, kind, removedAt: { $exists: false } },
    { $set: { removedAt: new Date(Math.max(Date.now(), register.newest + 1)) }, $unset: { verifier: 1 } },
  ).exec()
  return r.modifiedCount > 0
}

/**
 * Global: a removal a server sends up (`sealed: null`). ⚠ Mend 3 (ruling 2): **it names the PIN it removes**, and always
 * removes it, whatever the transit and the clocks: every live row of the person's register set at or before `bound`, the
 * later of the removal's own time (`at`, shifted) and the removed PIN's time (`pinSetAt`: as lgrai.app keeps it when
 * `pinClock` is `lgrai`; otherwise the server's, shifted, plus the up request's deadline, which bounds how much later
 * lgrai.app may have kept it), and every row that IS that PIN (`srcSetAt`, `setAt`). The tombstone keeps `removedAt` at
 * the latest of those, and names the PIN, so that the PIN sent again, or arriving late, is refused. A newer PIN in the
 * register that the server's feed delivers stays: `kept_newer`, and the feed then brings it (a newer one elsewhere stays too).
 *
 * ⚠ Mend 4 (ruling 3): `bound` never passes lgrai.app's now plus `UP_CLOCK_SKEW_MS`: a removal naming a PIN dated a year
 * ahead set the register's newest act a year ahead, and every later set on the account page with it.
 * ⚠ Mend 5 (ruling 2, the fifth review's P14): such a removal is CLAMPED, never refused. Mend 4 refused it whole
 * (`future_set_at`); the server then settled its tombstone, and the PIN lgrai.app held before the one removed (a PIN it
 * had replaced at that till) was delivered back and worked there again. Clamped, it removes every live row up to the
 * clamped bound, so that PIN goes too, and nothing is dated past the clamp.
 * ⚠ Mend 5 (ruling 1): it takes every live row of the PERSON (`every`), an org no server holds today included.
 * ⚠ Mend 6 (ruling 1): so it is called only for a person tied to the sending server (a membership, in any state, of an
 * org it holds): `receiveOne` refuses any other `not_a_member` first. Never call it without that check.
 */
export async function removeOne(
  it: CredentialChange,
  register: PersonRegister,
  filter: { identityId: string; orgId: string; kind: OnpremCredentialKind },
  at: number,
  offset: number,
  now: Date,
  /** A row the sending server's feed delivers LIVE (`feedDeliversLive`): only a newer one of those is `kept_newer`. */
  delivered: (r: RegisterRow) => boolean,
): Promise<UpResult> {
  // One queued before mend 3 names nothing beyond its own time.
  const pin = time(it.pinSetAt ?? it.setAt)
  const onLgrai = it.pinClock === 'lgrai'
  // Clamped, never refused (mend 5, ruling 2): a PIN dated past the limit is removed with everything up to the limit.
  const bound = Math.min(now.getTime() + UP_CLOCK_SKEW_MS, Math.max(at, onLgrai ? pin : pin + offset + UP_DEADLINE_MS))
  const isThat = (r: RegisterRow) => (onLgrai ? time(r.setAt) === pin : time(r.srcSetAt) === pin)
  const gone = register.every.filter(r => !r.removedAt && (time(r.setAt) <= bound || isThat(r)))
  const removedAt = new Date(Math.max(bound, ...gone.map(r => time(r.setAt))))
  for (const r of gone) {
    // Only the row as read: a PIN set on it since is a newer act, and stays.
    await OnpremCredential.updateOne({ _id: r._id, setAt: r.setAt, removedAt: { $exists: false } }, { $set: { removedAt }, $unset: { verifier: 1 } }).exec()
  }
  // The org's own row says the removal too, when it holds no live PIN: a tombstone naming the PIN, so that the PIN arriving
  // after its removal (a request that took longer) is refused by it. An own row removed here as another PIN keeps that
  // PIN's name.
  const ownGone = gone.find(r => String(r.orgId) === it.org)
  const named = onLgrai || (ownGone && !isThat(ownGone)) ? {} : { srcSetAt: new Date(pin) }
  try {
    await OnpremCredential.updateOne(
      { ...filter, $or: [{ removedAt: { $lt: removedAt } }, { removedAt: removedAt }] },
      { $set: { removedAt, ...named }, $unset: { verifier: 1 }, $setOnInsert: { setAt: removedAt, tvAtSet: it.tv } },
      { upsert: true },
    ).exec()
  } catch (e: any) {
    // The org's row holds a live PIN, or a later removal: it says enough.
    if (e?.code !== 11000) throw e
  }
  const kept = register.every.some(r => !r.removedAt && !gone.includes(r) && delivered(r))
  return { outcome: kept ? 'kept_newer' : 'removed' }
}
