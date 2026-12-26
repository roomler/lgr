import type { ClientSession } from 'mongoose'
import { mongoose } from 'db/connection'
import { RefreshToken, type IRefreshScope, type RefreshRevokeReason } from 'db/models'
import type { RefreshBearer } from './refresh-token.service.js'

/**
 * What a refresh family may go on as (2026-12): its SCOPE, written when the family begins and copied to every token
 * rotated out of it (`db/models/refresh-token.model.ts#IRefreshScope`). A family without one is an ordinary sign-in's.
 *
 * Two sign-ins that were kept out of refresh until now get a scoped family, each answering the reason it was kept out:
 *
 * - **A till's PIN sign-in** (`POST /api/auth/local/pin`) begins a PIN family. "A refresh would mint a PIN session a
 *   full one": a PIN family refreshes into a PIN session again (`amr: ['pin']`, the 12-hour shift), and only a PIN
 *   session refreshes with it (`scopeFits`). On every refresh it must also be asked at the till it began at, the same
 *   paired desktop under the same key, or the master's console (`atItsTill`), and the PIN it began on must still be
 *   the person's (`hasPin` with `pinSetAt`): a PIN set again, from here or from lgrai.app, or removed, ends it.
 * - **A sign-in redeemed on a desktop** (`POST /api/auth/desktop-code/redeem`) begins a desktop family. "A refresh
 *   would never re-check the desktop's registration": every refresh re-reads it, and the family lives while the desktop
 *   is registered as it was when the family began, active, in the same org and under the same key epoch
 *   (`loadActiveDesktop`, the check a desktop token gets). A revocation, a key rotation and a re-enrollment all end it.
 *   It refreshes sessions of the desktop's org only (`scopeFits`).
 *
 * This module is a leaf (it imports models only), so the services that end families (a PIN set, a desktop revoked)
 * can import it. The checks that read a desktop or a PIN are in `refresh-token.service.ts#scopeEnded`.
 */

/** The till a request comes from (`tillOf` in the API): a desktop paired with this master, on its LAN, or its console. */
export type Till = { source: 'lan'; desktopId: string; orgId: string; keyEpoch: number } | { source: 'console' }

export type PinScope = {
  kind: 'pin'
  /** The org the PIN signed in to: the till's, or the one named on the console. */
  orgId: string
  /** When the PIN the family began on was set. */
  pinSetAt: Date
} & ({ till: 'console' } | { till: 'lan'; desktopId: string; keyEpoch: number })

export type DesktopScope = { kind: 'desktop'; desktopId: string; orgId: string; keyEpoch: number }

export type RefreshScope = PinScope | DesktopScope

/** A PIN family's scope: the org the PIN signed in to, the till it signed in at, and the PIN it proved. */
export function pinScope(till: Till, orgId: string, pinSetAt: Date): PinScope {
  return till.source === 'console'
    ? { kind: 'pin', orgId, pinSetAt, till: 'console' }
    : { kind: 'pin', orgId, pinSetAt, till: 'lan', desktopId: till.desktopId, keyEpoch: till.keyEpoch }
}

/** A desktop family's scope: the desktop the sign-in was redeemed on, as it was registered then. */
export function desktopScope(desktop: { id: string; orgId: string; keyEpoch: number }): DesktopScope {
  return { kind: 'desktop', desktopId: desktop.id, orgId: desktop.orgId, keyEpoch: desktop.keyEpoch }
}

const oid = (id: string) => new mongoose.Types.ObjectId(id)

/** The scope as the family's records keep it. */
export function storedScope(scope: RefreshScope): IRefreshScope {
  if (scope.kind === 'desktop') {
    return { kind: 'desktop', orgId: oid(scope.orgId), desktopId: oid(scope.desktopId), keyEpoch: scope.keyEpoch }
  }
  const at = scope.till === 'lan' ? { till: 'lan' as const, desktopId: oid(scope.desktopId), keyEpoch: scope.keyEpoch } : { till: 'console' as const }
  return { kind: 'pin', orgId: oid(scope.orgId), pinSetAt: scope.pinSetAt, ...at }
}

/**
 * A record's scope, typed; null for an ordinary family (a record written before scopes, too).
 *
 * ⚠ It throws on a scope that lacks what its kind needs, which no code here writes. Taken for an ordinary family, such
 * a record would refresh into a full session; refused, it would sign the person out over a bug. A refresh that fails
 * signs nobody out, and the error says where to look.
 */
export function scopeOf(stored: IRefreshScope | null | undefined): RefreshScope | null {
  if (!stored) return null
  const orgId = stored.orgId ? String(stored.orgId) : ''
  const desktopId = stored.desktopId ? String(stored.desktopId) : ''
  const keyEpoch = typeof stored.keyEpoch === 'number' ? stored.keyEpoch : null
  if (stored.kind === 'desktop' && orgId && desktopId && keyEpoch !== null) return { kind: 'desktop', orgId, desktopId, keyEpoch }
  if (stored.kind === 'pin' && orgId && stored.pinSetAt instanceof Date) {
    const pinSetAt = stored.pinSetAt
    if (stored.till === 'console') return { kind: 'pin', orgId, pinSetAt, till: 'console' }
    if (stored.till === 'lan' && desktopId && keyEpoch !== null) return { kind: 'pin', orgId, pinSetAt, till: 'lan', desktopId, keyEpoch }
  }
  throw new Error(`A refresh token carries a scope this server cannot read (kind ${String(stored.kind)})`)
}

/**
 * Whether the tab's session may go on with this family at all. An ordinary family serves any session but a PIN one. A
 * scoped family serves an org session of its own org only: a PIN family a PIN session, a desktop family any other (the
 * desktop's org, which is where its sign-in lands unless the page named another). Refused WITHOUT ending the token
 * (`'scope'`): one browser keeps one refresh cookie for all its tabs, and a tab of the other kind (a manager's password
 * session beside the till's PIN one) or of another org (a switch keeps the cookie it found) may still be served by it.
 */
export function scopeFits(scope: RefreshScope | null, bearer: RefreshBearer): boolean {
  const pin = bearer.kind === 'org' && bearer.pin
  if (!scope) return !pin
  return bearer.kind === 'org' && bearer.orgId === scope.orgId && pin === (scope.kind === 'pin')
}

/**
 * Whether a PIN family's refresh is asked at the till the family began at: the same paired desktop, in the same org and
 * still under the key it had then (a rotation or a re-enrollment ends the family), or the master's console.
 */
export function atItsTill(scope: PinScope, here: Till | null): boolean {
  if (!here) return false
  if (scope.till === 'console') return here.source === 'console'
  return here.source === 'lan' && here.desktopId === scope.desktopId && here.orgId === scope.orgId && here.keyEpoch === scope.keyEpoch
}

// ── Ending families ───────────────────────────────────────────────────────────────────────────

/**
 * End every live token of the families `filter` names, with why. The one write that revokes refresh tokens; `session`
 * puts it in the caller's transaction (#1430 mend 3: a password set only if the person is still as read).
 */
export async function endRefreshFamilies(filter: Record<string, unknown>, reason: RefreshRevokeReason, session?: ClientSession): Promise<void> {
  await RefreshToken.updateMany({ ...filter, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: reason } }, { session }).exec()
}

/** A PIN set, changed or removed: the person's PIN families end, at every till. Their other families go on. */
export function endPinFamiliesOf(identityId: unknown): Promise<void> {
  return endRefreshFamilies({ identityId, 'scope.kind': 'pin' }, 'pin')
}

/**
 * A desktop revoked or re-keyed: every family scoped to it ends, the PIN families of its till and the sign-ins redeemed
 * on it. The refresh re-reads the desktop anyway (`scopeEnded`); this makes it show at once, with its reason.
 */
export function endDesktopFamilies(desktopId: string): Promise<void> {
  return endRefreshFamilies({ 'scope.desktopId': oid(desktopId) }, 'desktop')
}
