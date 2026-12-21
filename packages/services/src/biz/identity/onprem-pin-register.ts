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
 * - a set on the account page writes its org's row, newer than the register (`max(now, newest + 1 ms)`);
 * - a removal on the account page removes every live row of the register (removing more is never a security fault);
 * - a PIN or a removal a server sends up (`receiveOne`, `removeOne`) is judged against it.
 */

/** One row of a person's register, as `personPinState` reads it. */
export interface RegisterRow { _id: unknown; orgId: unknown; setAt: Date; removedAt?: Date; srcSetAt?: Date; tvAtSet?: number }

export interface PersonRegister {
  rows: RegisterRow[]
  /** The newest `setAt` of a live row, the newest `removedAt`, and the later of the two (`-Infinity` for none). */
  live: number
  removed: number
  newest: number
  /** The orgs of the person's rows that are NOT in the register (no server holds them, and none is their home). */
  outside: string[]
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
  let live = -Infinity
  let removed = -Infinity
  for (const r of rows) {
    if (r.removedAt) removed = Math.max(removed, time(r.removedAt))
    else live = Math.max(live, time(r.setAt))
  }
  return { rows, live, removed, newest: Math.max(live, removed), outside: orgs.filter(o => !inside.has(o)) }
}

/**
 * Global: the account page removes the person's credential of `kind`: every live row of the register, at the register's
 * newest act. True when one was live.
 */
export async function removeFromRegister(identityId: string, orgId: string, kind: OnpremCredentialKind): Promise<boolean> {
  const register = await personPinState(identityId, kind, orgId)
  // `$nin` the orgs outside, not `$in` the ones read: a row of a server org written since the read goes too.
  const r = await OnpremCredential.updateMany(
    { identityId, kind, orgId: { $nin: register.outside }, removedAt: { $exists: false } },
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
 * ⚠ Mend 4 (ruling 3): `bound` never passes lgrai.app's now plus `UP_CLOCK_SKEW_MS`, and a `pinSetAt` past that (by
 * lgrai.app's clock) is refused, `future_set_at`, as a PIN would be: a removal naming a PIN dated a year ahead set the
 * register's newest act a year ahead, and every later set on the account page with it.
 */
export async function removeOne(
  it: CredentialChange,
  register: PersonRegister,
  filter: { identityId: string; orgId: string; kind: OnpremCredentialKind },
  at: number,
  offset: number,
  now: Date,
  /** A row the sending server's feed delivers: only a newer one of those is `kept_newer` (`receiveOne`). */
  delivered: (r: RegisterRow) => boolean,
): Promise<UpResult> {
  // One queued before mend 3 names nothing beyond its own time.
  const pin = time(it.pinSetAt ?? it.setAt)
  const onLgrai = it.pinClock === 'lgrai'
  const limit = now.getTime() + UP_CLOCK_SKEW_MS
  if ((onLgrai ? pin : pin + offset) > limit) return { outcome: 'refused', code: 'future_set_at' }
  const bound = Math.min(limit, Math.max(at, onLgrai ? pin : pin + offset + UP_DEADLINE_MS))
  const isThat = (r: RegisterRow) => (onLgrai ? time(r.setAt) === pin : time(r.srcSetAt) === pin)
  const gone = register.rows.filter(r => !r.removedAt && (time(r.setAt) <= bound || isThat(r)))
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
  const kept = register.rows.some(r => !r.removedAt && !gone.includes(r) && delivered(r))
  return { outcome: kept ? 'kept_newer' : 'removed' }
}
