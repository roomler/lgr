import { hkdfSync } from 'node:crypto'
import { config, nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { homeOf, isHomeHere } from 'db/home/home'
import { Identity, LocalCredential, NodeState, OnpremCredential, Org, ServerNode, User, type OnpremCredentialKind } from 'db/models'
import { logger } from '../../logger/logger.js'
import { signJws, verifyJws } from '../crypto/ed-jws.js'
import { isSealPublicKey, openSealed, sealPublicKeyOf, sealTo } from '../crypto/node-seal.js'
import { acceptedIdpKeys } from '../idp/idp-token.js'
import { idpIssuerKey } from '../idp/idp.service.js'
import { publishSealKey } from '../node/node-seal-key.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { hasOwnCredential } from './account.service.js'
import { CREDENTIAL_UP_STATE, UP_CLOCK_SKEW_MS, UP_DEADLINE_MS, UP_HOLD_MS, pinRuleViolation, sayRemovedThere, type UpRemoval } from './local-credentials.service.js'
import { redeemOnpremCode, type OnpremCodeRefusal } from './onprem-code.service.js'
import { endPinFamiliesOf } from './refresh-scope.js'
import { verifyPassword } from './session.service.js'

/**
 * Local credentials for an org's on-prem server, set on lgrai.app (FR-20.40, plan step P2-4c).
 *
 * A person works on a master with "Sign in with LGR" while the line is up (FR-20.39), and with a
 * local password (or, at a till, operator code + PIN) when it is not. They set those HERE, on their
 * account, before the org moves too (§8). Then:
 * 1. **Global keeps only an argon2id verifier** (`OnpremCredential`, node state), and refuses a local
 *    password equal to the person's lgrai.app one.
 * 2. **The credential feed delivers it sealed** (`GET /api/node/v1/credential-changes`): each value
 *    sealed to that master's seal key, which the master's NODE key vouches for (`node-seal-key.ts`),
 *    so a TLS-inspecting proxy on the way (FR-20.53) reads nothing it could guess a PIN from.
 * 3. **The master opens it** into `local_credentials` (`source: 'lgrai'`), where its PIN sign-in
 *    (P1-5) and its password sign-in (`auth.service.ts#passwordHashFor`) find it.
 *
 * - **Invalidation** (FR-20.40): a credential is live while the person's `tokenVersion` is the one it
 *   was set at, and they are active. A password change or a sign-out everywhere ends it on lgrai.app
 *   and, through the identity feed, on the master (`dropDeadCredentials`).
 * - **One per person and kind on a master** (P1-5's model), so a person with credentials for two orgs
 *   on one master gets the newer. A credential the person set on the master itself wins when newer,
 *   and the feed never removes one until lgrai.app holds it.
 * - **B39: a PIN set at a linked server goes UP** (`credentialUpPass`, below), sealed to lgrai.app's
 *   seal key, so that lgrai.app keeps it as it keeps one set here and a replacement server receives
 *   it. A local password never goes up: only this feed writes one on a server.
 */

export class OnpremCredentialError extends Error {
  /** `extra`: what the answer carries besides the code and message (mend 2: `clock_skew`'s `skew`). */
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message)
  }
}

const KINDS: readonly OnpremCredentialKind[] = ['password', 'pin']
export const isOnpremCredentialKind = (v: unknown): v is OnpremCredentialKind => KINDS.includes(v as OnpremCredentialKind)

/** S-09's rule for a password, here too: a local password stands in for the global one. */
export const LOCAL_PASSWORD_MIN = 12

/** #1444: what a refused code says. */
const CODE_REFUSALS: Record<OnpremCodeRefusal, string> = {
  code_required: 'Ask for a code: we mail it to your address, and it proves that this is you.',
  wrong_code: 'That code is not the one we mailed.',
  code_spent: 'That code has expired or was used: ask for a new one.',
  code_attempts: 'Too many wrong codes: ask for a new one.',
}

function requireGlobal(): void {
  if (nodeRole() !== 'global') throw new OnpremCredentialError(404, 'not_found', 'Not found.')
}

const OBJECT_ID = /^[0-9a-f]{24}$/

// ── Global: the person's account ────────────────────────────────────────────────────────────

export interface OnpremOrgView {
  orgId: string
  orgName: string
  orgSlug: string
  /** A PIN signs in with an operator code; without one there is nothing for it to prove. */
  operatorCode: boolean
  /** The org's on-prem servers. `ready`: it can receive credentials (its seal key is registered). */
  servers: Array<{ id: string; name: string; ready: boolean }>
  password: { setAt: string; live: boolean } | null
  pin: { setAt: string; live: boolean } | null
}

/** The person's orgs that have an on-prem server, and what they have set for each. */
export async function onpremServersOf(identityId: string): Promise<OnpremOrgView[]> {
  requireGlobal()
  const identity: any = await Identity.findById(identityId, { tokenVersion: 1, isActive: 1 }).lean()
  if (!identity) return []
  const members: any[] = await User.find({ identityId, isActive: true }, { orgId: 1, operatorCode: 1 }).lean()
  const orgIds = members.map(m => m.orgId)
  const nodes: any[] = await ServerNode.find({ orgIds: { $in: orgIds }, status: 'active' }, { name: 1, orgIds: 1, sealKey: 1 }).lean()
  if (!nodes.length) return []
  const [orgs, creds]: [any[], any[]] = await Promise.all([
    Org.find({ _id: { $in: orgIds } }, { name: 1, slug: 1 }).lean(),
    OnpremCredential.find({ identityId, orgId: { $in: orgIds }, removedAt: { $exists: false } }, { orgId: 1, kind: 1, setAt: 1, tvAtSet: 1 }).lean(),
  ])
  const tv = identity.tokenVersion ?? 0
  const view = (orgId: string, kind: OnpremCredentialKind) => {
    const c = creds.find(x => String(x.orgId) === orgId && x.kind === kind)
    return c ? { setAt: new Date(c.setAt).toISOString(), live: identity.isActive !== false && c.tvAtSet === tv } : null
  }
  const out: OnpremOrgView[] = []
  for (const m of members) {
    const orgId = String(m.orgId)
    const servers = nodes.filter(n => (n.orgIds ?? []).some((o: unknown) => String(o) === orgId))
    const org = orgs.find(o => String(o._id) === orgId)
    if (!servers.length || !org) continue
    out.push({
      orgId,
      orgName: org.name,
      orgSlug: org.slug,
      operatorCode: !!m.operatorCode,
      servers: servers.map(n => ({ id: String(n._id), name: n.name, ready: isSealPublicKey(n.sealKey) })),
      password: view(orgId, 'password'),
      pin: view(orgId, 'pin'),
    })
  }
  return out.sort((a, b) => a.orgName.localeCompare(b.orgName))
}

/**
 * Set (or change) the person's local password or PIN for an org's on-prem server.
 *
 * - **Proven by the person's password** when they have one, which must be their own (rule 3: a
 *   password an admin set may be known to that admin, who would then hold the person's way into the
 *   master as well).
 * - ⚠ #1444: **a person with no password** (a provider-only one, whose confirmed sign-in is rule 3's
 *   credential) **proves it with a code mailed to their PROVEN address** (`onprem-code.service.ts`),
 *   never with a session alone: a stolen session then set a lasting way into the org's server. An
 *   unproven address sets nothing (`confirm_current_address`). The code is redeemed last, after every
 *   other check, so a refused PIN never spends it.
 * - ⚠ **A local password equal to the lgrai.app one is refused** (FR-20.40): a master never holds
 *   the global password, and a person who reused it would have put it there.
 */
export async function setOnpremCredential(input: {
  identityId: string
  orgId: string
  kind: OnpremCredentialKind
  secret: string
  currentPassword?: string
  /** #1444: the code mailed to a person with no password. */
  code?: string
}): Promise<{ setAt: Date }> {
  requireGlobal()
  if (!OBJECT_ID.test(input.orgId)) throw new OnpremCredentialError(404, 'not_a_member', 'You are not a member of that organization.')
  const identity = await Identity.findById(input.identityId).select('+password email emailVerified tokenVersion isActive passwordSetBy oauthProviders').exec()
  if (!identity || identity.isActive === false) throw new OnpremCredentialError(401, 'not_a_person', 'Sign in again.')
  if (identity.password) {
    if (!(await verifyPassword(input.currentPassword ?? '', identity.password))) {
      throw new OnpremCredentialError(403, 'wrong_password', 'That is not your password.')
    }
  }
  if (!hasOwnCredential(identity)) {
    throw new OnpremCredentialError(403, 'own_password_required', 'Choose a password of your own first: the one you have was set for you.')
  }
  if (!identity.password && identity.emailVerified !== true) {
    throw new OnpremCredentialError(409, 'confirm_current_address', 'Confirm your address first: we send a link to it from your account page.')
  }
  const member: any = await User.findOne({ identityId: identity._id, orgId: input.orgId, isActive: true }, { operatorCode: 1 }).lean()
  if (!member) throw new OnpremCredentialError(404, 'not_a_member', 'You are not a member of that organization.')
  if (!(await ServerNode.exists({ orgIds: input.orgId, status: 'active' }))) {
    throw new OnpremCredentialError(409, 'no_server', 'That organization has no on-prem server.')
  }

  if (input.kind === 'password') {
    if (input.secret.length < LOCAL_PASSWORD_MIN) {
      throw new OnpremCredentialError(422, 'password_rule', `A local password has at least ${LOCAL_PASSWORD_MIN} characters.`)
    }
    if (identity.password && (await verifyPassword(input.secret, identity.password))) {
      throw new OnpremCredentialError(422, 'same_as_global', 'Choose a local password different from your lgrai.app password.')
    }
  } else {
    if (!member.operatorCode) {
      throw new OnpremCredentialError(422, 'no_operator_code', 'A PIN signs in with an operator code, and you have none in that organization.')
    }
    const violation = pinRuleViolation(input.secret)
    if (violation) throw new OnpremCredentialError(422, 'pin_rule', violation)
  }
  if (!identity.password) {
    const refused = await redeemOnpremCode({ _id: identity._id, email: identity.email, tokenVersion: identity.tokenVersion }, input.code, { orgId: input.orgId, kind: input.kind })
    if (refused) throw new OnpremCredentialError(refused === 'code_attempts' ? 429 : 403, refused, CODE_REFUSALS[refused])
  }

  const verifier = await Bun.password.hash(input.secret, { algorithm: 'argon2id' })
  // ⚠ Mend 3 (ruling 1): the person acts now, so this is the newest act of their register: later than every PIN and
  // removal it holds, a removal kept at a time a little ahead included (`receiveOne`).
  const register = await personPinState(String(identity._id), await orgsSharingAServerWith(input.orgId), input.kind)
  const setAt = new Date(Math.max(Date.now(), register.newest + 1))
  await OnpremCredential.updateOne(
    { identityId: identity._id, orgId: input.orgId, kind: input.kind },
    { $set: { verifier, tvAtSet: identity.tokenVersion ?? 0, setAt }, $unset: { removedAt: 1, srcSetAt: 1 } },
    { upsert: true },
  ).exec()
  return { setAt }
}

/**
 * Remove it. The tombstone tells the master, which removes its copy.
 *
 * ⚠ Mend 2 (ruling 1): **one per person and kind on a server.** A server keeps ONE PIN of a person (and one local
 * password), whichever of its orgs delivered it, so the person's row of every org that shares a server with this one goes
 * too: otherwise the feed's daily full pass delivers the removed PIN back to that server through another org's row.
 */
export async function removeOnpremCredential(identityId: string, orgId: string, kind: OnpremCredentialKind): Promise<boolean> {
  requireGlobal()
  if (!OBJECT_ID.test(orgId)) return false
  const orgIds = await orgsSharingAServerWith(orgId)
  // Mend 3 (ruling 1): the newest act of the register, as a set here is.
  const register = await personPinState(identityId, orgIds, kind)
  const r = await OnpremCredential.updateMany(
    { identityId, orgId: { $in: orgIds }, kind, removedAt: { $exists: false } },
    { $set: { removedAt: new Date(Math.max(Date.now(), register.newest + 1)) }, $unset: { verifier: 1 } },
  ).exec()
  return r.modifiedCount > 0
}

/**
 * Global: the org, and every org an ACTIVE server of it holds too (what that server's credential feed delivers,
 * `credentialChangesFor`): the orgs whose rows make the person's one register on those servers (mend 3, ruling 1).
 */
async function orgsSharingAServerWith(orgId: string): Promise<string[]> {
  const nodes: any[] = await ServerNode.find({ orgIds: orgId, status: 'active' }, { orgIds: 1 }).lean()
  return [...new Set([orgId, ...nodes.flatMap(n => (n.orgIds ?? []).map(String))])]
}

/** One row of a person's register, as `personPinState` reads it. */
interface RegisterRow { _id: unknown; orgId: unknown; setAt: Date; removedAt?: Date; srcSetAt?: Date; tvAtSet?: number }

/**
 * ⚠ Mend 3 (ruling 1): ONE register per person per server. lgrai.app keeps a credential per ORG row, and a server keeps
 * ONE per person and kind, whichever of its orgs delivered it. So every decision about a credential a server holds
 * compares against the person's newest event across the rows of ALL the orgs that server's feed delivers
 * (`orgsSharingAServerWith`): the newest `setAt` of a live row (`live`), and the newest `removedAt` (`removed`).
 * `newest` is the later of the two. Used by `receiveOne` for a PIN and a removal from a server, and by
 * `setOnpremCredential` and `removeOnpremCredential`, whose act is the newest of the register.
 */
async function personPinState(identityId: string, orgIds: readonly string[], kind: OnpremCredentialKind): Promise<{ rows: RegisterRow[]; live: number; removed: number; newest: number }> {
  const rows: RegisterRow[] = await OnpremCredential.find({ identityId, kind, orgId: { $in: orgIds } }, { orgId: 1, setAt: 1, removedAt: 1, srcSetAt: 1, tvAtSet: 1 }).lean() as any
  let live = -Infinity
  let removed = -Infinity
  for (const r of rows) {
    if (r.removedAt) removed = Math.max(removed, new Date(r.removedAt).getTime())
    else live = Math.max(live, new Date(r.setAt).getTime())
  }
  return { rows, live, removed, newest: Math.max(live, removed) }
}

// ── The credential feed ─────────────────────────────────────────────────────────────────────

export interface CredentialChange {
  iid: string
  org: string
  kind: OnpremCredentialKind
  /** The `tokenVersion` it was set at: on the master it works only while the person is there. */
  tv: number
  setAt: string
  /** The verifier, sealed to the master's seal key. Null: the master has none (any more). */
  sealed: string | null
  /**
   * B39 mend 3 (ruling 2), a removal sent UP only: the `setAt` of the PIN it removes, and `pinClock: 'lgrai'` when that
   * time is lgrai.app's own (a PIN it delivered, or one whose time it answered), else the server's.
   */
  pinSetAt?: string
  pinClock?: 'lgrai' | 'here'
}

const CRED_PAGE = 100
const CRED_STATE_ID = 'credential-feed'
const FULL_EVERY_MS = 24 * 60 * 60_000

/** What a sealed value is bound to: this master, and every clear field of its item. */
export const credentialAad = (nodeId: string, c: Omit<CredentialChange, 'sealed'>): string =>
  `onprem-credential|${nodeId}|${c.iid}|${c.org}|${c.kind}|${c.tv}|${c.setAt}`

function parseCursor(cursor: unknown): { at: Date; id: string } | null {
  const [iso, id] = typeof cursor === 'string' ? cursor.split('|') : []
  const at = new Date(iso ?? '')
  return Number.isFinite(at.getTime()) && OBJECT_ID.test(id ?? '') ? { at, id } : null
}

/**
 * Global: the credentials of the node's orgs changed after `after`, oldest first, each live one
 * sealed to the node's seal key. A dead one (removed, superseded by a password change, a person or a
 * membership no longer active) travels as `sealed: null`, so the master removes its copy.
 */
export async function credentialChangesFor(node: any, after: unknown, limit = CRED_PAGE): Promise<{ items: CredentialChange[]; cursor: string | null; more: boolean; sealKey: string }> {
  requireGlobal()
  // A cloned disk holds this server's seal key too: nothing more is delivered until an administrator
  // registers the real one again (FR-20.51).
  if (node.cloneAlarm?.at) {
    throw new OnpremCredentialError(409, 'clone_alarm', 'Another machine is connected as this server: no credentials are delivered until an administrator registers the real one again.')
  }
  if (!isSealPublicKey(node.sealKey)) {
    throw new OnpremCredentialError(409, 'no_seal_key', 'This server has not registered its seal key yet.')
  }
  const n = Math.min(Math.max(1, Number(limit) || CRED_PAGE), CRED_PAGE)
  const from = parseCursor(after)
  const filter: Record<string, unknown> = { orgId: { $in: node.orgIds ?? [] } }
  if (from) filter.$or = [{ updatedAt: { $gt: from.at } }, { updatedAt: from.at, _id: { $gt: from.id } }]
  const rows: any[] = await OnpremCredential.find(filter).select('+verifier').sort({ updatedAt: 1, _id: 1 }).limit(n + 1).lean()
  const page = rows.slice(0, n)
  const iids = [...new Set(page.map(r => String(r.identityId)))]
  const [people, members]: [any[], any[]] = await Promise.all([
    Identity.find({ _id: { $in: iids } }, { tokenVersion: 1, isActive: 1 }).lean(),
    User.find({ identityId: { $in: iids }, orgId: { $in: node.orgIds ?? [] }, isActive: true }, { identityId: 1, orgId: 1 }).lean(),
  ])
  const person = new Map(people.map(p => [String(p._id), p]))
  const member = new Set(members.map(m => `${m.identityId}|${m.orgId}`))
  const items = page.map((r): CredentialChange => {
    const clear = { iid: String(r.identityId), org: String(r.orgId), kind: r.kind as OnpremCredentialKind, tv: r.tvAtSet ?? 0, setAt: new Date(r.setAt).toISOString() }
    const p = person.get(clear.iid)
    const live = !r.removedAt && typeof r.verifier === 'string' && !!p && p.isActive !== false
      && (p.tokenVersion ?? 0) === clear.tv && member.has(`${clear.iid}|${clear.org}`)
    return { ...clear, sealed: live ? sealTo(node.sealKey, JSON.stringify({ verifier: r.verifier }), credentialAad(String(node._id), clear)) : null }
  })
  const last = page[page.length - 1]
  return {
    items,
    cursor: last ? `${new Date(last.updatedAt).toISOString()}|${last._id}` : from && typeof after === 'string' ? after : null,
    more: rows.length > n,
    sealKey: node.sealKey,
  }
}

/**
 * Global, for a move (FR-20.79 step 3): every live credential of one org's people, sealed to the
 * node's seal key — the feed's own items, so the master opens them exactly as it opens the feed's.
 * They travel inside the copy because the feed delivers only to people a master already holds.
 */
export async function sealedCredentialsForMove(node: any, orgId: string): Promise<CredentialChange[]> {
  const one = { ...node, orgIds: [orgId] }
  const out: CredentialChange[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await credentialChangesFor(one, cursor, CRED_PAGE)
    out.push(...page.items.filter(i => i.sealed !== null))
    if (!page.more || !page.cursor) return out
    cursor = page.cursor
  }
}

/**
 * The master, after a move brought people here: the credential feed runs from the beginning on its
 * next pass. It skipped them while this server did not hold them, and moved its cursor past.
 */
export async function forgetCredentialCursor(): Promise<void> {
  await NodeState.updateOne({ _id: CRED_STATE_ID }, { $set: { 'value.fullAt': null } }).exec()
}

const shapeOk = (it: any): it is CredentialChange =>
  !!it && OBJECT_ID.test(it.iid) && OBJECT_ID.test(it.org) && isOnpremCredentialKind(it.kind)
  && Number.isInteger(it.tv) && it.tv >= 0 && typeof it.setAt === 'string' && Number.isFinite(new Date(it.setAt).getTime())
  && (it.sealed === null || typeof it.sealed === 'string')
  && (it.pinSetAt === undefined || (typeof it.pinSetAt === 'string' && Number.isFinite(new Date(it.pinSetAt).getTime())))
  && (it.pinClock === undefined || it.pinClock === 'lgrai' || it.pinClock === 'here')

/**
 * The master: apply a page. A value that does not open is not applied, and the caller does not move
 * past it: lgrai.app sealed it to a key this master no longer has, and seals to the new one once the
 * supervisor has signed it in (within ten minutes).
 *
 * B39, which PIN wins here (one per person, whichever org delivered it):
 * - ⚠ **A tombstone holds back** (mend 3): a PIN removed here whose removal lgrai.app has not answered stays a tombstone
 *   (`removePin`), and a delivered PIN at or before its `holdUntil` is not applied (`heldBack`): lgrai.app still delivers
 *   it, the daily full pass too, while the removal cannot go up. ⚠ The write's own FILTER says it again (no live PIN newer,
 *   no tombstone holding it), so a removal made between this page's read and its write is not undone by it: no second
 *   read. A held-back item comes again: the pass that held it back forgets its cursor (`credentialFeedPass`).
 * - ⚠ **A PIN set here that lgrai.app has not judged yet is not replaced** by one delivered near its time (mend 3): their
 *   `setAt`s are on two clocks. The up round, which runs before this pass, decides: `taken`, and this one is the newest;
 *   `kept_newer`, and this PIN yields to the one lgrai.app delivers (the round forgets the feed's cursor so that it comes).
 * - A delivered tombstone takes away the PIN lgrai.app delivered for that org, and a PIN set here that lgrai.app took at
 *   that very time (mend 3: lgrai.app's own now, it removed it there).
 */
export async function applyCredentialChanges(
  items: readonly unknown[],
  key: { privateKey: string },
  nodeId: string,
): Promise<{ applied: number; unopened: number; live: string[]; heldBack: number }> {
  let applied = 0
  let unopened = 0
  let heldBack = 0
  const live: string[] = []
  // A PIN set here is judged by the up round only while that round reaches a lgrai.app that keeps one.
  const upCloud = ((await NodeState.findById(CREDENTIAL_UP_STATE, { 'value.cloud': 1 }).lean()) as any)?.value?.cloud
  const roundJudges = upCloud !== 'cloud_too_old' && upCloud !== 'bad_seal'
  for (const raw of items) {
    if (!shapeOk(raw)) continue
    const it = raw
    // Only the people this master holds: it never creates anyone.
    const person: any = await Identity.findById(it.iid, { tokenVersion: 1, isActive: 1 }).lean()
    if (!person) continue
    // Set before a password change this master already knows of: dead on arrival, so it is not kept.
    const stale = person.isActive === false || it.tv < (person.tokenVersion ?? 0)
    if (it.sealed === null || stale) {
      const r = await LocalCredential.deleteOne({
        identityId: it.iid,
        kind: it.kind,
        removedAt: { $exists: false },
        $or: [
          { source: 'lgrai', forOrgId: it.org },
          // Mend 3: a PIN set here that lgrai.app took at this very time (its answer adopted), removed there since.
          { source: { $exists: false }, upRefused: { $exists: false }, setAt: new Date(it.setAt), upAt: new Date(it.setAt) },
          // Mend 3: a PIN set here that lgrai.app answered it holds a newer one than: it yields to lgrai.app's register,
          // whose newer PIN this pass delivers (the round forgot the cursor), and whose removal takes it away.
          { source: { $exists: false }, upRefused: 'kept_newer' },
        ],
      }).exec()
      applied += r.deletedCount
      continue
    }
    let verifier: unknown
    try {
      verifier = JSON.parse(openSealed(key.privateKey, it.sealed, credentialAad(nodeId, it)) ?? 'null')?.verifier
    } catch {
      verifier = undefined
    }
    if (typeof verifier !== 'string' || !verifier.startsWith('$argon2')) {
      unopened++
      continue
    }
    live.push(`${it.iid}|${it.kind}|${it.org}`)
    const setAt = new Date(it.setAt)
    const held: any = await LocalCredential.findOne({ identityId: it.iid, kind: it.kind }).select('+verifier').lean()
    if (held?.removedAt) {
      if (setAt.getTime() <= new Date(held.holdUntil ?? held.removedAt).getTime()) {
        heldBack++
        continue
      }
    } else if (held) {
      const judged = !!held.upAt && new Date(held.upAt).getTime() === new Date(held.setAt).getTime()
      const pending = !held.source && !judged
      if (pending && roundJudges && Math.abs(new Date(held.setAt).getTime() - setAt.getTime()) <= UP_HOLD_MS) continue
      // lgrai.app answered that it holds a newer PIN than this one: the one it delivers replaces it.
      const yields = !held.source && judged && held.upRefused === 'kept_newer'
      // Newest wins, and what is already here is left alone: the daily full pass must not reset a
      // failure streak by writing the same credential again.
      if (!yields && new Date(held.setAt).getTime() > setAt.getTime()) continue
      const same = new Date(held.setAt).getTime() === setAt.getTime() && held.tvAtSet === it.tv
      // Mend 1 (ruling 2): one PIN for two orgs comes once per org; the one held is it whatever org it was kept for, so the
      // pass neither rewrites it nor resets its failure streak.
      if (same && held.source === 'lgrai' && (String(held.forOrgId) === it.org || held.verifier === verifier)) continue
      // B39: the PIN set HERE that went up comes back: lgrai.app holds it now, so it is lgrai.app's (its removal there
      // takes it away here), and its failure streak stays.
      if (same && !held.source && held.verifier === verifier) {
        applied += (await LocalCredential.updateOne({ _id: held._id, source: { $exists: false }, removedAt: { $exists: false } }, { $set: { source: 'lgrai', forOrgId: it.org } }).exec()).modifiedCount
        continue
      }
    }
    // ⚠ Mend 3 (ruling 6): the write's FILTER is the person's row as read, so a write that landed since (a removal here,
    // which leaves a tombstone; a PIN set here) makes it match nothing, and it is not applied: no second read. With none
    // read, it only inserts (a fresh `_id`): a row there by then is a duplicate of the person's one row.
    const asRead = held
      ? { _id: held._id, setAt: held.setAt, removedAt: held.removedAt ?? { $exists: false }, upAt: held.upAt ?? { $exists: false }, source: held.source ?? { $exists: false } }
      : { _id: new mongoose.Types.ObjectId(), identityId: it.iid, kind: it.kind }
    try {
      const r = await LocalCredential.updateOne(
        asRead,
        {
          $set: { verifier, tvAtSet: it.tv, setAt, source: 'lgrai', forOrgId: it.org, failures: 0 },
          $unset: { nextAttemptAt: 1, removedAt: 1, holdUntil: 1, upAt: 1, upRefused: 1 },
        },
        { upsert: !held },
      ).exec()
      if (r.matchedCount || r.upsertedCount) applied++
      else heldBack++
    } catch (e: any) {
      if (e?.code !== 11000) throw e
      heldBack++
    }
  }
  return { applied, unopened, live, heldBack }
}

/**
 * The master, after the identity feed has made a person's `tokenVersion` or active state current:
 * their credentials set before it are dead, here as on lgrai.app (FR-20.40), so they go. A tombstone
 * of an active person stays until its removal is answered (mend 3).
 */
export async function dropDeadCredentials(identityId: string, tv: number, active: boolean): Promise<number> {
  const filter = active ? { identityId, tvAtSet: { $lt: tv }, removedAt: { $exists: false } } : { identityId }
  return (await LocalCredential.deleteMany(filter).exec()).deletedCount
}

/**
 * The master's credential pass, run by the identity feed's tick after its own: what changed since
 * the cursor, and once a day everything, after which a delivered credential lgrai.app no longer has
 * goes (a tombstone it missed).
 *
 * ⚠ Mend 3 (ruling 3): a pass that held an item back (a removal here not answered yet) forgets its cursor when it ends,
 * so the next pass delivers that item again, not the daily full pass.
 */
export async function credentialFeedPass(
  token: { server: string; token: string },
  now: Date,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const nodeId = config.node.id
  const key = await publishSealKey()
  if (!key || !nodeId) return 0
  let heldBack = 0
  try {
    return await feedPages(token, now, fetchImpl, nodeId, key, n => { heldBack += n })
  } finally {
    if (heldBack) await forgetCredentialCursor()
  }
}

async function feedPages(
  token: { server: string; token: string },
  now: Date,
  fetchImpl: typeof fetch,
  nodeId: string,
  key: { publicKey: string; privateKey: string },
  heldBack: (n: number) => void,
): Promise<number> {
  const state: any = (await NodeState.findById(CRED_STATE_ID).lean())?.value ?? {}
  // A new seal key: everything sealed before was sealed to the old one, so start from the beginning.
  const full = !state.fullAt || state.sealKey !== key.publicKey || now.getTime() - new Date(state.fullAt).getTime() > FULL_EVERY_MS
  let cursor: string | undefined = full ? undefined : state.cursor
  let applied = 0
  let complete = false
  const live = new Set<string>()
  for (let page = 0; page < 50; page++) {
    const url = new URL('/api/node/v1/credential-changes', token.server)
    if (cursor) url.searchParams.set('after', cursor)
    url.searchParams.set('limit', String(CRED_PAGE))
    const res = await fetchWithTimeout(url, { headers: { authorization: `Bearer ${token.token}` } }, { timeoutMs: 20_000, fetchImpl })
    const body: any = await res.json().catch(() => ({}))
    if (res.status === 409 && body?.code === 'no_seal_key') return applied // the supervisor has not signed it in yet
    if (!res.ok) {
      logger.warn({ status: res.status }, 'the credential feed was refused this round')
      return applied
    }
    if (body?.sealKey !== key.publicKey) {
      logger.info('lgrai.app does not have this master\'s seal key yet; the credential feed waits')
      return applied
    }
    const r = await applyCredentialChanges(Array.isArray(body?.items) ? body.items : [], key, nodeId)
    applied += r.applied
    heldBack(r.heldBack)
    for (const k of r.live) live.add(k)
    if (r.unopened) {
      logger.warn({ unopened: r.unopened }, 'credentials from lgrai.app did not open; the credential feed waits')
      return applied
    }
    cursor = typeof body?.cursor === 'string' ? body.cursor : cursor
    complete = !body?.more
    await NodeState.updateOne(
      { _id: CRED_STATE_ID },
      { $set: { value: { cursor, sealKey: key.publicKey, fullAt: full && complete ? now : state.sealKey === key.publicKey ? state.fullAt ?? null : null } } },
      { upsert: true },
    )
    if (complete) break
  }
  if (full && complete) {
    const delivered: any[] = await LocalCredential.find({ source: 'lgrai' }, { identityId: 1, kind: 1, forOrgId: 1 }).lean()
    const gone = delivered.filter(c => !live.has(`${c.identityId}|${c.kind}|${c.forOrgId}`)).map(c => c._id)
    if (gone.length) {
      applied += (await LocalCredential.deleteMany({ _id: { $in: gone } }).exec()).deletedCount
    }
  }
  if (applied) logger.info({ applied }, 'Applied local credentials from lgrai.app')
  return applied
}

// ── A PIN set at a server goes up (B39, FR-20.40) ───────────────────────────────────────────

/*
 * A person sets a PIN where they stand: on their lgrai.app account, or at the linked server, signed in with their
 * password (`local-credentials.service.ts#setPin`). One set at the server goes UP, so that lgrai.app keeps it as it keeps
 * one set on the account page and the credential feed delivers it to every server of the org, a replacement one
 * included: its owner then signs in there at a till with the line cut.
 *
 * - ⚠ **Sealed as the ones sent down are** (`crypto/node-seal.ts`), never the PIN and never a verifier in the clear
 *   (criterion 23): to lgrai.app's seal key, which lgrai.app's IDENTITY key vouches for (`CLOUD_SEAL_TYPE`, a statement
 *   the server verifies with the identity keys built into its package, never a key it learned over the network, so a
 *   TLS-inspecting proxy, FR-20.53, cannot put its own in), and bound to the server that sends it and to every clear
 *   field of its item (`upAad`, apart from the feed's `credentialAad`).
 * - lgrai.app's seal key is derived from its identity key (`cloudSealKey`): every pod holds the same one, and a new
 *   identity key makes a new one, which the next round's statement names.
 * - ⚠ **Only a PIN.** A local password is lgrai.app's to set, and only its feed writes one on a server: lgrai.app refuses
 *   a password sent up (`password_from_cloud`), and the server sends none.
 * - lgrai.app takes it only from a server that is the org's HOME, for a person active there with an active membership,
 *   at the person's current `tokenVersion`; newest wins against what it holds (a removal included). It writes the
 *   person's credential (`OnpremCredential`, node state), never the org's data.
 * - A PIN removed at the server goes up as a removal (`sealed: null`), or the feed would deliver it back.
 * - ⚠ **The cloud's half is rolled before a server release carries this half.** A cloud without the routes answers 404:
 *   the server says so (`cloud_too_old`, in its log and on the person's PIN card) and the PIN works on the server meanwhile.
 */

export const CLOUD_SEAL_TYPE = 'lgr-cloud-seal+jws'
const UP_PAGE = 100
const UP_ITEMS_MAX = 400
/** Bun's argon2id is m=65536, t=2, p=1; a verifier far past that would make every sign-in at a till a denial of service. */
const VERIFIER_SHAPE = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/

/** What a value sent up is bound to: the server that sends it, and every clear field of its item. */
export const upAad = (nodeId: string, c: Omit<CredentialChange, 'sealed'>): string =>
  `onprem-credential-up|${nodeId}|${c.iid}|${c.org}|${c.kind}|${c.tv}|${c.setAt}`

let cloudKey: { kid: string; publicKey: string; privateKey: string } | undefined

/** Global: its seal key, derived from its identity key. Null while it has none (Sign in with LGR is off too). */
export function cloudSealKey(): { publicKey: string; privateKey: string } | null {
  const issuer = idpIssuerKey()
  if (!issuer.ok) return null
  if (cloudKey?.kid === issuer.key.kid) return cloudKey
  const ikm = issuer.key.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
  const privateKey = Buffer.from(hkdfSync('sha256', ikm, 'lgr-cloud-seal', 'v1', 32)).toString('base64url')
  const publicKey = sealPublicKeyOf(privateKey)
  if (!publicKey) return null
  cloudKey = { kid: issuer.key.kid, publicKey, privateKey }
  return cloudKey
}

/** Global: its seal key, for this server, signed by its identity key. */
export function cloudSealStatement(node: any, now = Date.now()): string {
  requireGlobal()
  const issuer = idpIssuerKey()
  const key = cloudSealKey()
  if (!issuer.ok || !key) throw new OnpremCredentialError(503, 'not_configured', 'lgrai.app cannot receive credentials now.')
  return signJws(CLOUD_SEAL_TYPE, { v: 1, iss: 'lgrai.app', aud: String(node._id), seal: key.publicKey, iat: Math.floor(now / 1000) }, issuer.key)
}

/**
 * The server: lgrai.app's seal key from its statement, when an identity key built into this package signed it for this
 * server. Null otherwise. No clock is asked: a server's may be wrong, and an old statement names only a key that
 * lgrai.app held.
 */
export function cloudSealOf(statement: unknown, nodeId: string, keys = acceptedIdpKeys()): string | null {
  const v = verifyJws(statement, CLOUD_SEAL_TYPE, keys)
  if (!v.ok) return null
  const c = v.payload
  return c?.v === 1 && c.iss === 'lgrai.app' && c.aud === nodeId && isSealPublicKey(c.seal) ? c.seal : null
}

export type UpOutcome = 'taken' | 'held' | 'kept_newer' | 'removed' | 'refused'
/** `at`: the `setAt` lgrai.app keeps a PIN it took or holds at, which the server adopts (mend 1, ruling 3). */
export interface UpResult { outcome: UpOutcome; code?: string; at?: string }

/**
 * Mend 2 (ruling 2): how far a server's clock may be from lgrai.app's, either way (`UP_CLOCK_SKEW_MS`). The up request
 * carries the server's `now`; within this, lgrai.app shifts each item's `setAt` by the offset it measures (never past its
 * own now), so that a PIN or a removal is compared by lgrai.app's clock alone; past it, it refuses the round whole
 * (`clock_skew`, with `skew` `ahead` or `behind`), and the PIN card says so. An item still past lgrai.app's now by more
 * than this once shifted (a clock that jumped) is refused alone (`future_set_at`).
 *
 * ⚠ Mend 3 (ruling 4): the offset measured includes the request's one-way delay, at most its deadline
 * (`UP_DEADLINE_MS`, 20 s): a server's act may count up to that much later than it was. A known limit, not an NTP.
 */
export { UP_CLOCK_SKEW_MS, UP_DEADLINE_MS }

/**
 * Global: a page of PINs (and removals) a server sends up, one result per item in the order sent. `sentAt`: the server's
 * `now` as it sent them (mend 2, ruling 2).
 */
export async function receiveCredentials(node: any, items: readonly unknown[], sentAt: unknown, now = new Date()): Promise<{ results: UpResult[] }> {
  requireGlobal()
  if (node.cloneAlarm?.at) {
    throw new OnpremCredentialError(409, 'clone_alarm', 'Another machine is connected as this server: no credential is taken until an administrator registers the real one again.')
  }
  const theirs = typeof sentAt === 'string' ? new Date(sentAt).getTime() : Number.NaN
  if (!Number.isFinite(theirs)) throw new OnpremCredentialError(422, 'malformed', 'The server\'s time is missing.')
  const offset = now.getTime() - theirs
  if (Math.abs(offset) > UP_CLOCK_SKEW_MS) {
    throw new OnpremCredentialError(409, 'clock_skew', 'This server\'s clock is more than five minutes off lgrai.app\'s: no PIN set there is taken until it is set right.', { skew: offset < 0 ? 'ahead' : 'behind' })
  }
  const key = cloudSealKey()
  if (!key) throw new OnpremCredentialError(503, 'not_configured', 'lgrai.app cannot receive credentials now.')
  const results: UpResult[] = []
  for (const raw of items) results.push(await receiveOne(node, key, raw, now, offset))
  return { results }
}

async function receiveOne(node: any, key: { privateKey: string }, raw: unknown, now: Date, offset: number): Promise<UpResult> {
  const refuse = (code: string): UpResult => ({ outcome: 'refused', code })
  if (!shapeOk(raw)) return refuse('malformed')
  const it = raw
  const nodeId = String(node._id)
  // ⚠ Only a PIN: a local password is set here, and only the feed writes one on a server.
  if (it.kind !== 'pin') return refuse('password_from_cloud')
  if (!(node.orgIds ?? []).some((o: unknown) => String(o) === it.org) || (await homeOf(it.org, { fresh: true })).home !== nodeId) {
    return refuse('org_not_on_node')
  }
  // Mend 2 (ruling 2): by lgrai.app's clock, the server's shifted by the offset measured for this request, and never past
  // lgrai.app's now: a PIN never wins by a date lgrai.app has not reached. The answer's `at` gives it back.
  const sent = new Date(it.setAt).getTime()
  const shifted = sent + offset
  const at = Math.min(shifted, now.getTime())
  const filter = { identityId: it.iid, orgId: it.org, kind: it.kind }
  // ⚠ Mend 3 (ruling 1): the person's ONE register on this server: every org row its feed delivers.
  const register = await personPinState(it.iid, await orgsSharingAServerWith(it.org), 'pin')
  const time = (d: unknown) => (d ? new Date(d as Date).getTime() : Number.NaN)
  if (it.sealed === null) return removeOne(it, register, filter, at, offset)
  if (shifted > now.getTime() + UP_CLOCK_SKEW_MS) return refuse('future_set_at')
  const [person, member]: [any, unknown] = await Promise.all([
    Identity.findById(it.iid, { tokenVersion: 1, isActive: 1 }).lean(),
    User.exists({ identityId: it.iid, orgId: it.org, isActive: true }),
  ])
  // One answer for a person lgrai.app does not know and for one who is not a member: it says nothing of who exists.
  if (!person || person.isActive === false || !member) return refuse('not_a_member')
  // Set before a password change or a sign-out everywhere the server had not heard of yet: dead, so not kept.
  if (it.tv !== (person.tokenVersion ?? 0)) return refuse('stale')
  let verifier: unknown
  try {
    verifier = JSON.parse(openSealed(key.privateKey, it.sealed, upAad(nodeId, it)) ?? 'null')?.verifier
  } catch {
    verifier = undefined
  }
  if (typeof verifier !== 'string') return refuse('unopened')
  const shape = VERIFIER_SHAPE.exec(verifier)
  if (!shape || Number(shape[1]) > 262_144 || Number(shape[2]) > 10 || Number(shape[3]) > 8) return refuse('not_a_verifier')

  // This very PIN, as this server sent it before (`srcSetAt`): its rows are not another act.
  const isThis = (r: RegisterRow) => time(r.srcSetAt) === sent
  // Sent again, or for a second org of the person: kept at the time it was first kept, so that every row of it is one PIN.
  const first = register.rows.find(r => !r.removedAt && isThis(r))
  const keep = first ? time(first.setAt) : at
  // ⚠ A removal wins a tie, and a removal that named this PIN wins whatever the clocks: the PIN itself sent again (an
  // answer that was lost, a replay) never brings it back (mend 1, ruling 1b; mend 3, ruling 2). Mend 2 (ruling 3): the
  // server deletes its PIN on this answer, as the newest act, the removal, says.
  if (register.removed >= keep || register.rows.some(r => r.removedAt && isThis(r))) return refuse('removed')
  // ⚠ Mend 3 (ruling 1): taken only when newer than every other PIN of the register, a tie going to the one held.
  if (register.rows.some(r => !r.removedAt && !isThis(r) && time(r.setAt) >= keep)) return { outcome: 'kept_newer' }
  const own = register.rows.find(r => String(r.orgId) === it.org)
  if (own && !own.removedAt && isThis(own) && own.tvAtSet === it.tv) return { outcome: 'held', at: new Date(time(own.setAt)).toISOString() }
  try {
    // As the account page keeps one: the verifier, the version it was set at, when. The filter holds the rules above
    // against a write to this row that landed in between, a removal's tie included (`$lt`).
    await OnpremCredential.updateOne(
      { ...filter, setAt: { $lte: new Date(keep) }, $or: [{ removedAt: { $exists: false } }, { removedAt: { $lt: new Date(keep) } }] },
      { $set: { verifier, tvAtSet: it.tv, setAt: new Date(keep), srcSetAt: new Date(sent) }, $unset: { removedAt: 1 } },
      { upsert: true },
    ).exec()
    return { outcome: 'taken', at: new Date(keep).toISOString() }
  } catch (e: any) {
    // A newer one landed between the read and the write.
    if (e?.code === 11000) return { outcome: 'kept_newer' }
    throw e
  }
}

/**
 * Global: a removal a server sends up (`sealed: null`). ⚠ Mend 3 (ruling 2): **it names the PIN it removes**, and always
 * removes it, whatever the transit and the clocks: every live row of the person's register (ruling 1) set at or before
 * `bound`, the later of the removal's own time (`at`, shifted) and the removed PIN's time (`pinSetAt`: as lgrai.app keeps
 * it when `pinClock` is `lgrai`; otherwise the server's, shifted, plus the up request's deadline, which bounds how much
 * later lgrai.app may have kept it), and every row that IS that PIN (`srcSetAt`, `setAt`). The tombstone keeps
 * `removedAt` at the latest of those, and names the PIN, so that the PIN sent again, or arriving late, is refused. A
 * newer PIN in the register stays: `kept_newer`, and the server's feed then brings it.
 */
async function removeOne(
  it: CredentialChange,
  register: Awaited<ReturnType<typeof personPinState>>,
  filter: { identityId: string; orgId: string; kind: OnpremCredentialKind },
  at: number,
  offset: number,
): Promise<UpResult> {
  const time = (d: unknown) => (d ? new Date(d as Date).getTime() : Number.NaN)
  // One queued before mend 3 names nothing beyond its own time.
  const pin = time(it.pinSetAt ?? it.setAt)
  const onLgrai = it.pinClock === 'lgrai'
  const bound = Math.max(at, onLgrai ? pin : pin + offset + UP_DEADLINE_MS)
  const isThat = (r: RegisterRow) => (onLgrai ? time(r.setAt) === pin : time(r.srcSetAt) === pin)
  const gone = register.rows.filter(r => !r.removedAt && (time(r.setAt) <= bound || isThat(r)))
  const removedAt = new Date(Math.max(bound, ...gone.map(r => time(r.setAt))))
  for (const r of gone) {
    // Only the row as read: a PIN set on it since is a newer act, and stays.
    await OnpremCredential.updateOne({ _id: r._id, setAt: r.setAt, removedAt: { $exists: false } }, { $set: { removedAt }, $unset: { verifier: 1 } }).exec()
  }
  // The org's own row says the removal too, when it holds no live PIN: a tombstone naming the PIN, so that the PIN arriving
  // after its removal (a request that took longer) is refused by it.
  // An own row removed here as another PIN keeps that PIN's name.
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
  const kept = register.rows.some(r => !r.removedAt && !gone.includes(r))
  return { outcome: kept ? 'kept_newer' : 'removed' }
}

export type UpRound = 'idle' | 'nothing' | 'unreachable' | 'cloud_too_old' | 'bad_seal' | 'refused' | 'sent'

/**
 * The `setAt` a PIN set here takes from lgrai.app's answer (`at`): only one lgrai.app could have kept it at, within
 * `UP_CLOCK_SKEW_MS` of its `setAt` either way (mend 2, ruling 2). Anything else (an answer changed on the way) leaves the
 * PIN's own.
 */
function cloudAtOf(at: unknown, setAt: Date): Date {
  const mine = new Date(setAt)
  const t = typeof at === 'string' ? new Date(at).getTime() : NaN
  return Number.isFinite(t) && Math.abs(t - mine.getTime()) <= UP_CLOCK_SKEW_MS ? new Date(t) : mine
}

/** The orgs whose home is here that the person is a member of: lgrai.app keeps a PIN per org. */
async function orgsHereOf(identityId: unknown): Promise<string[]> {
  const orgIds = (await User.distinct('orgId', { identityId }).exec()).map(String)
  const here: string[] = []
  for (const orgId of orgIds) if (await isHomeHere(orgId)) here.push(orgId)
  return here.sort()
}

let saidTooOld = false

/** What the round learnt of lgrai.app, for the person's PIN card (`local-credentials.service.ts#pinCloudOf`). */
async function sayCloud(cloud: UpRound, extra: Record<string, unknown> = {}): Promise<void> {
  await NodeState.updateOne({ _id: CREDENTIAL_UP_STATE }, { $set: { 'value.cloud': cloud, 'value.at': new Date(), ...extra } }, { upsert: true }).exec()
}

/**
 * The server's round, on the identity feed's tick after the identity changes and BEFORE the credential feed's pass
 * (`identity-feed.service.ts#identityFeedPass`), so that the feed's pass right after brings a PIN that went up back as
 * lgrai.app's: every PIN set here that lgrai.app has not answered for (`upAt` is not its `setAt`; a PIN set before B39
 * too), and every removal here, sent up sealed. A PIN of a person whose version moved past it is dead and never sent.
 * One that did not open there (lgrai.app's key changed in between) goes again next round.
 *
 * Mend 1 (ruling 3): lgrai.app answers the `at` it keeps a PIN at (its own now, when this server's clock is a little
 * ahead), and the PIN's `setAt` here becomes that `at` before `upAt` marks it, so that the feed delivers back the very
 * PIN held here. A `setAt` far past lgrai.app's clock is refused (`future_set_at`), and the PIN card says so.
 */
export async function credentialUpPass(
  token: { server: string; token: string },
  now: Date,
  fetchImpl: typeof fetch = fetch,
): Promise<UpRound> {
  const nodeId = config.node.id
  if (nodeRole() !== 'master' || !nodeId) return 'idle'
  const started = Date.now()
  const state: any = (await NodeState.findById(CREDENTIAL_UP_STATE).lean())?.value ?? {}
  const removals: UpRemoval[] = (Array.isArray(state.removals) ? state.removals : []).slice(0, UP_PAGE)
  const pins: any[] = await LocalCredential.find({ kind: 'pin', source: { $exists: false }, removedAt: { $exists: false }, $expr: { $ne: ['$upAt', '$setAt'] } })
    .select('+verifier').sort({ setAt: 1 }).limit(UP_PAGE).lean()
  if (!pins.length && !removals.length) return 'nothing'

  // What goes up, in the clear but for the seal. A dead PIN (its person's version moved past it) is never sent, and
  // neither is one with no org here; each is set aside, so that it never holds a live one out of the round's page.
  type Sent = { pin?: any; removal?: UpRemoval }
  const planned: Array<{ clear: Omit<CredentialChange, 'sealed'>; from: Sent }> = []
  // ⚠ Mend 3: the removals first, so that a PIN set here after one is judged against it, as it came after it.
  for (const removal of removals) {
    // Mend 2 (ruling 2): when it was removed here, which lgrai.app shifts by the clocks' offset (one queued before: its PIN's).
    // Mend 3 (ruling 2): beside it, the PIN it removes, so that lgrai.app removes that very PIN.
    const at = removal.at ?? removal.setAt
    const pin = { pinSetAt: removal.setAt, pinClock: removal.clock === 'lgrai' ? 'lgrai' as const : 'here' as const }
    for (const org of await orgsHereOf(removal.iid)) planned.push({ clear: { iid: removal.iid, org, kind: 'pin', tv: 0, setAt: at, ...pin }, from: { removal } })
  }
  for (const pin of pins) {
    const person: any = await Identity.findById(pin.identityId, { tokenVersion: 1, isActive: 1 }).lean()
    const orgs = person ? await orgsHereOf(pin.identityId) : []
    const dead = !person || person.isActive === false || pin.tvAtSet !== (person.tokenVersion ?? 0) ? 'stale' : !orgs.length ? 'no_org' : null
    if (dead) {
      await LocalCredential.updateOne({ _id: pin._id, setAt: pin.setAt, source: { $exists: false } }, { $set: { upAt: pin.setAt, upRefused: dead } }).exec()
      continue
    }
    for (const org of orgs) {
      planned.push({ clear: { iid: String(pin.identityId), org, kind: 'pin', tv: pin.tvAtSet ?? 0, setAt: new Date(pin.setAt).toISOString() }, from: { pin } })
    }
  }
  if (!planned.length) {
    // A removal of a person with no org here any more has nothing to tell.
    if (removals.length) await settleRemovals(removals)
    return 'nothing'
  }
  // What the route takes at once; a PIN or a removal cut from this round goes whole in the next.
  const cut = new Set<unknown>(planned.slice(UP_ITEMS_MAX).map(p => p.from.pin ?? p.from.removal))
  planned.length = Math.min(planned.length, UP_ITEMS_MAX)

  const headers = { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' }
  const ask = (path: string, init: RequestInit = {}) =>
    fetchWithTimeout(new URL(path, token.server), { ...init, headers }, { timeoutMs: 20_000, fetchImpl }).catch((err: unknown) => {
      logger.info({ err: String((err as Error)?.message ?? err) }, 'lgrai.app could not be reached for the PINs set here; they wait')
      return null
    })
  const tooOld = async (): Promise<UpRound> => {
    if (!saidTooOld) logger.warn('lgrai.app does not keep a PIN set at a server yet (it has no route for one): each PIN set here works on this server only, until lgrai.app is updated')
    saidTooOld = true
    await sayCloud('cloud_too_old')
    return 'cloud_too_old'
  }

  const sealRes = await ask('/api/node/v1/credential-seal')
  if (!sealRes) return 'unreachable'
  if (sealRes.status === 404) return tooOld()
  if (!sealRes.ok) {
    logger.warn({ status: sealRes.status }, 'lgrai.app did not give its seal key this round; PINs set here wait')
    return 'unreachable'
  }
  const cloudSeal = cloudSealOf((await sealRes.json().catch(() => /* not JSON: no statement, so no key */ ({})))?.statement, nodeId)
  if (!cloudSeal) {
    logger.warn('lgrai.app\'s seal key is not signed by an identity key this server knows; no PIN goes up')
    await sayCloud('bad_seal')
    return 'bad_seal'
  }

  const from = planned.map(p => p.from)
  const items: CredentialChange[] = planned.map(({ clear, from: f }) => ({
    ...clear,
    sealed: f.pin ? sealTo(cloudSeal, JSON.stringify({ verifier: f.pin.verifier }), upAad(nodeId, clear)) : null,
  }))
  // Mend 2 (ruling 2): this server's clock as the request leaves, from which lgrai.app measures the clocks' offset.
  const sentAt = new Date(now.getTime() + (Date.now() - started)).toISOString()
  const res = await ask('/api/node/v1/credentials', { method: 'POST', body: JSON.stringify({ now: sentAt, items }) })
  if (!res) return 'unreachable'
  if (res.status === 404) return tooOld()
  const body: any = await res.json().catch(() => /* not JSON: no results, said below */ ({}))
  if (!res.ok || !Array.isArray(body?.results)) {
    const code = typeof body?.code === 'string' ? body.code : null
    const skew = code === 'clock_skew' && (body?.skew === 'ahead' || body?.skew === 'behind') ? body.skew : null
    if (skew) logger.warn({ skew }, 'this server\'s clock is more than five minutes off lgrai.app\'s: no PIN set here goes up until it is set right')
    else logger.warn({ status: res.status, code }, 'lgrai.app refused the PINs set here this round')
    await sayCloud('refused', { 'value.code': code, 'value.skew': skew })
    return 'refused'
  }
  saidTooOld = false

  // A PIN is answered for once every item of it has an answer that holds (one that did not open goes again).
  const again = new Set<unknown>()
  const refusedFor = new Map<unknown, string>()
  const tookAt = new Map<unknown, Date>()
  const keptNewer = new Set<unknown>()
  const removedThere = new Set<unknown>()
  const removalsAgain = new Set<UpRemoval>()
  let cloudNewer = false
  from.forEach((f, i) => {
    const r = body.results[i]
    const retry = !r || (r.outcome === 'refused' && r.code === 'unopened')
    if (f.pin) {
      if (retry) again.add(f.pin)
      else if (r.outcome === 'taken' || r.outcome === 'held') { if (!tookAt.has(f.pin)) tookAt.set(f.pin, cloudAtOf(r.at, f.pin.setAt)) }
      else if (r.outcome === 'kept_newer') keptNewer.add(f.pin)
      else if (r.outcome === 'refused' && r.code === 'removed') removedThere.add(f.pin)
      else if (!refusedFor.has(f.pin)) refusedFor.set(f.pin, String(r.code ?? 'refused'))
    } else if (f.removal && retry) removalsAgain.add(f.removal)
    else if (f.removal && r.outcome === 'kept_newer') cloudNewer = true
  })
  for (const pin of new Set(from.map(f => f.pin).filter(Boolean))) {
    if (again.has(pin) || cut.has(pin)) continue
    // Held when an org of it took it; otherwise, lgrai.app holds a newer one (the card says so), or it was refused.
    const at = tookAt.get(pin)
    // ⚠ Mend 2 (ruling 3): the newest act wins. lgrai.app answers `removed` when the person removed their PIN there after
    // this one was set: the PIN goes here too (only as read: one set again meanwhile stays), and the card says where.
    // ⚠ Mend 3 (ruling 2): a removal there wins over an org that took it, whatever came first in the answer.
    if (removedThere.has(pin)) {
      const gone = await LocalCredential.deleteOne({ _id: pin._id, setAt: pin.setAt, source: { $exists: false } }).exec()
      if (gone.deletedCount) {
        logger.info({ identityId: String(pin.identityId) }, 'a PIN set here was removed on lgrai.app after it was set; it is removed here too')
        await sayRemovedThere(pin.identityId, pin.setAt)
        await endPinFamiliesOf(pin.identityId)
      }
      continue
    }
    const why = at ? undefined : keptNewer.has(pin) ? 'kept_newer' : refusedFor.get(pin)
    if (why === 'kept_newer') cloudNewer = true
    if (why && why !== 'kept_newer') logger.warn({ identityId: String(pin.identityId), code: why }, 'lgrai.app refused a PIN set here; it works on this server only')
    // Only the PIN as read: one set again during the round goes up next round. One taken is kept at lgrai.app's `at`.
    await LocalCredential.updateOne(
      { _id: pin._id, setAt: pin.setAt, source: { $exists: false } },
      why ? { $set: { upAt: pin.setAt, upRefused: why } } : { $set: { setAt: at, upAt: at }, $unset: { upRefused: 1 } },
    ).exec()
  }
  // A removal of a person with no org here any more has nothing to tell: it goes too.
  const answered = removals.filter(r => !removalsAgain.has(r) && !cut.has(r))
  if (answered.length) await settleRemovals(answered)
  // ⚠ Mend 3 (ruling 3): lgrai.app holds a newer PIN than one sent (a PIN, or one a removal did not take away). The feed
  // may have passed it while it was held back here, or while this server's own PIN was waiting for this answer: its next
  // pass delivers everything again, not the daily full pass.
  if (cloudNewer) await forgetCredentialCursor()
  await sayCloud('sent')
  return 'sent'
}

/**
 * The server: removals lgrai.app answered (or that have nothing to tell) leave the queue, and each one's tombstone goes
 * with it, in ONE transaction (mend 3): a tombstone left without its removal would hold back a newer PIN for good. Only as
 * read: a removal queued since, or a PIN set over the tombstone, stays.
 */
async function settleRemovals(answered: readonly UpRemoval[]): Promise<void> {
  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      await NodeState.updateOne({ _id: CREDENTIAL_UP_STATE }, { $pull: { 'value.removals': { $in: answered } } }, { session }).exec()
      // The tombstone of that PIN (its `setAt`): a PIN removed since leaves one of its own, and the queue that one's entry.
      for (const r of answered) {
        const setAt = new Date(r.setAt)
        if (Number.isFinite(setAt.getTime())) await LocalCredential.deleteOne({ identityId: r.iid, kind: 'pin', removedAt: { $exists: true }, setAt }, { session }).exec()
      }
    })
  } finally {
    await session.endSession()
  }
}
