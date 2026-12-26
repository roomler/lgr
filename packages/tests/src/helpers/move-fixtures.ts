import { expect } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { HOME_CACHE_MS } from 'db/home/home'
import { Identity, OnpremCredential, Org, OrgMove, ServerNode, User } from 'db/models'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { generateSealKey } from 'services/biz/crypto/node-seal'
import { importMoveBundle } from 'services/biz/move/move-bundle'
import { copyFor, moveTick, startMove } from 'services/biz/move/move.service'
import { HOME_LINE_VERSION } from 'services/biz/move/home-digest'
import * as masterVersion from 'services/biz/move/master-version'
import { createTestContact, createTestOrg } from './factories'
import { makeNodeStub, nodeEnrollBody } from './node-stub'
import { handleUplinkMessage, handleUplinkOpen } from '../../../api/src/websocket/uplink'

/**
 * A shop on lgrai.app and the master it moves to, as the move suites build them (`move.flow.test.ts`,
 * `old-copy.flow.test.ts`). The suites close `sockets` after each case.
 */

export const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
export const TOKEN = 'https://lgrai.app/api/node/v1/token'
export const LOCAL_PASSWORD = 'site-only-password-42'
export const sockets: any[] = []
let n = 0

export const db = () => mongoose.connection.db as any
export const orgDir = (orgId: unknown) => join(config.upload.dir, String(orgId))

export function fakeWs() {
  const closed: Array<{ code?: number; reason?: string }> = []
  return {
    raw: { id: Math.random() },
    send: () => {},
    close: (code?: number, reason?: string) => { closed.push({ code, reason }) },
    closed,
  }
}

export async function socket(token: string, ch: 'bulk' | 'interactive') {
  const ws = fakeWs()
  handleUplinkOpen(ws, ch)
  await handleUplinkMessage(ws, JSON.stringify({ t: 'hello', v: 1, ch, token, bootNonce: 'boot-move', versions: { app: '0.1.0', protocol: 1 } }))
  sockets.push(ws)
  return ws
}

/** A person and their membership of `orgId`, with everything a master must never hold set. */
export async function member(orgId: unknown, name: string, opts: { role?: string; tokenVersion?: number; credential?: boolean } = {}) {
  const k = ++n
  const person = await Identity.create({
    email: `${name.toLowerCase()}-${k}@move.test`, emailVerified: true, firstName: name, lastName: 'Shop', tokenVersion: opts.tokenVersion ?? 3,
    password: await Bun.password.hash('global-password'), passwordSetBy: 'self',
    oauthProviders: [{ provider: 'google', providerId: `g-${k}`, verified: true, linkedAt: new Date() }],
    lastOrgId: orgId, isActive: true,
  } as any)
  const user = await User.create({
    orgId, identityId: person._id, email: person.email, username: `${name.toLowerCase()}${k}`, firstName: name, lastName: 'Shop',
    isActive: true, password: await Bun.password.hash('per-org-copy'),
    oauthProviders: [{ provider: 'google', providerId: `g-${k}` }], lastLoginAt: new Date(),
  } as any)
  // The legacy key 0015 gives the role by (`userToken` in move.flow.test.ts), through the driver: no schema names it (FR-27 P3-9).
  await User.collection.updateOne({ _id: user._id }, { $set: { role: opts.role ?? 'member', permissions: [] } })
  if (opts.credential) {
    await OnpremCredential.create({ identityId: person._id, orgId, kind: 'password', verifier: await Bun.password.hash(LOCAL_PASSWORD, { algorithm: 'argon2id' }), tvAtSet: opts.tokenVersion ?? 3, setAt: new Date() })
  }
  return { person, user }
}

/**
 * A shop on lgrai.app, its master registered at Full and connected, healthy, with a seal key: a
 * move to it passes every preflight check.
 */
export async function shop() {
  ;(config.node as any).role = 'global'
  const org = await createTestOrg({ slug: `move-${++n}` } as any)
  const orgId = org._id as any
  await Org.collection.updateOne({ _id: orgId }, { $set: { 'settings.integrations': { drive: { refreshToken: 'only-on-lgrai' } } } })
  const ana = await member(orgId, 'Ana', { role: 'admin', credential: true })
  const boris = await member(orgId, 'Boris', { tokenVersion: 4 })
  // Boris has no local credential: the admin acknowledges him.
  const contact = await createTestContact(orgId, { companyName: 'Typed Ltd' })
  const B = mongoose.mongo.BSON
  await db().collection('contacts').updateOne({ _id: contact._id }, { $set: { extra: { whole: new B.Double(5), long: B.Long.fromNumber(7), money: B.Decimal128.fromString('1.10'), ref: new B.ObjectId() } } })
  mkdirSync(join(orgDir(orgId), 'docs'), { recursive: true })
  writeFileSync(join(orgDir(orgId), 'docs', 'receipt.txt'), 'касова бележка 7')

  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(orgId), String(ana.user._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  const seal = generateSealKey()
  await ServerNode.updateOne({ _id: stub.nodeId }, { $set: { sealKey: seal.publicKey, health: { at: new Date(), api: { ok: true }, disk: { freeBytes: 50 * 1024 ** 3 } } } })
  const interactive = await socket(token, 'interactive')
  const bulk = await socket(token, 'bulk')
  return { orgId, ana, boris, contact, stub, nodeId: stub.nodeId, token, seal, interactive, bulk, allow: [String(boris.person._id)] }
}

export type Shop = Awaited<ReturnType<typeof shop>>

/** The record of a move of `s`'s org that ended `minutesAgo`. */
export function recorded(s: Shop, kind: string, from: string, to: string, minutesAgo: number, extra: Record<string, unknown> = {}) {
  const at = new Date(Date.now() - minutesAgo * 60_000)
  return OrgMove.create({ orgId: s.orgId, kind, state: 'done', from, to, epochFrom: 1, epochTo: 2, startedBy: s.ana.user._id, startedAt: at, endedAt: at, steps: [], ...extra } as any)
}
/** What a move back verified, from a server whose release kept a record of what it left. */
export const verifiedCopy = () => ({ digests: { contacts: { count: 1, sha256: 'b'.repeat(64) } }, at: new Date(Date.now() - 10 * 60_000), lineVersion: HOME_LINE_VERSION, serverReleaseWhenLeft: masterVersion.TAKE_OVER_MASTER_VERSION })

/**
 * Start a move and run the tick past the home cache's lifetime: the copy is built. `afterStart` runs between the two:
 * what a bug or a hand might leave in the frozen org past the preflight (raw: the freeze refuses the app's writes).
 */
export async function copying(s: Shop, afterStart?: (s: Shop) => Promise<void>) {
  const move: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
  await afterStart?.(s)
  expect(await moveTick(new Date(Date.now() + 2 * HOME_CACHE_MS + 1_000))).toBe(1)
  return (await OrgMove.findById(move._id).lean()) as any
}

/** A built move, and the report a master that imported it would send. */
export async function shopWithCopy() {
  const s = await shop()
  const built = await copying(s)
  const target = mongoose.connection.getClient().db(`${db().databaseName}-copy-${n}`)
  try {
    const paths = await copyFor(s.nodeId, String(built._id))
    const imported = await importMoveBundle(target as any, s.orgId, paths.bundle, { applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) })
    return { ...s, built, report: { digests: imported.digests, people: imported.people, credentials: imported.credentials } }
  } finally {
    await target.dropDatabase()
  }
}
