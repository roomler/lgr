import { rolesFromSets } from 'migrations/migrations/0015-roles-from-sets'
import { tokenize } from 'services/biz/auth.service'
import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { orgYearNow, createTestContact } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { LOCAL_PASSWORD, type Shop, copying, db, member, orgDir, recorded, shop, shopWithCopy, socket, sockets, verifiedCopy } from '../helpers/move-fixtures'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, Identity, LocalCredential, NodeState, OnpremCredential, Org, OrgHome, OrgMove, ServerNode, User } from 'db/models'
import { HOME_CACHE_MS, forgetAllHomes, homeOf } from 'db/home/home'
import { openSealed } from 'services/biz/crypto/node-seal'
import { credentialAad } from 'services/biz/identity/onprem-credentials.service'
import { FILES_SIDECAR_FORMAT_ORG, KEEPING_FILE, restoreFilesSidecar } from 'services/biz/backup/backup-files.service'
import { PEOPLE_FIELDS, collectionDigests, discardMoveImport, importMoveBundle, orgHasData, writeMoveBundle } from 'services/biz/move/move-bundle'
import { MoveError, abortMove, copied, copyFor, currentMove, moveTick, movesForNode, preflightMove, startMove } from 'services/biz/move/move.service'
import { moveWorkerTick } from 'services/biz/move/move-worker.service'
import { logger } from 'services/logger'
import * as moveWorker from 'services/biz/move/move-worker.service'
import { HOME_LINE_VERSION, homeDigests } from 'services/biz/move/home-digest'
import * as masterVersion from 'services/biz/move/master-version'
import { TENURE_REFUSED } from 'services/biz/move/move-back.service'
import { TAKE_OVER_REFUSALS, refusalWords } from 'services/biz/move/take-over.service'
import { noteWentBack } from 'services/biz/home/series-lock.service'
import { keptImportTick } from 'services/biz/move/kept-import.service'
import { oldCopyRound } from 'services/biz/move/old-copy-removal.service'
import { legalSeriesOf, recordLastNumbers } from 'services/biz/move/promote.service'
import { getNextNumber } from 'services/biz/sequence.service'
import { createApiApp } from '../../../api/src/api.js'
import { CLOSE, handleUplinkClose, rewelcomeNode, tickConn } from '../../../api/src/websocket/uplink'

/**
 * Moving an org from lgrai.app to its master (FR-20.79, plan step P3-6a).
 *
 * Global's half runs here as global; the master's half runs as a master against the same database
 * once global's state is cleared, with a stand-in for lgrai.app's node routes that serves the copy
 * global built. The two halves therefore exchange a real copy, and each is checked against the other.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile }
const scratch = mkdtempSync(join(tmpdir(), 'lgr-move-'))
let n = 0

let app: any
beforeAll(async () => {
  await setupTestDB()
  app = createApiApp()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
  rmSync(scratch, { recursive: true, force: true })
}, 60_000)

afterEach(async () => {
  for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  forgetAllHomes()
  await clearCollections()
}, 60_000)

describe('the copy (FR-20.79 step 3)', () => {
  it('is type-exact, carries the people as who they are, and nothing a master must never hold', async () => {
    const s = await shop()
    const path = join(scratch, `bundle-${n}.ndjson.zst`)
    const items = [{ iid: String(s.ana.person._id), org: String(s.orgId), kind: 'password', tv: 3, setAt: new Date().toISOString(), sealed: 'sealed-to-the-master' }]
    const b = await writeMoveBundle(db(), s.orgId, path, { credentials: items })
    expect(b.people).toBe(2)
    expect(b.credentials).toBe(1)
    expect(b.digests).toEqual(await collectionDigests(db(), s.orgId))

    const target = mongoose.connection.getClient().db(`${db().databaseName}-move-${n}`)
    try {
      const kept: unknown[] = []
      const got = await importMoveBundle(target as any, s.orgId, path, { applyCredentials: async xs => { kept.push(...xs); return { live: xs.map(String), unopened: 0 } } })
      expect(got.digests).toEqual(b.digests)
      expect(got.people).toBe(2)
      expect(got.credentials).toBe(1)
      expect(kept).toEqual(items)

      // Every BSON type as global stored it.
      const raw = (d: any, id: unknown) => d.collection('contacts').findOne({ _id: id }, { promoteValues: false })
      const B = mongoose.mongo.BSON
      expect(Buffer.from(B.serialize(await raw(target, s.contact._id))).equals(Buffer.from(B.serialize(await raw(db(), s.contact._id))))).toBe(true)

      const users = await target.collection('users').find({ orgId: s.orgId }).toArray()
      expect(users).toHaveLength(2)
      for (const u of users) {
        expect(u.password).toBeUndefined()
        expect(u.oauthProviders).toBeUndefined()
        expect(u.lastLoginAt).toBeUndefined() // the node observes it itself
        expect(u.identityId).toBeTruthy()
      }
      const org: any = await target.collection('orgs').findOne({ _id: s.orgId })
      expect(org.settings.integrations).toBeUndefined()
      expect(org.settings.baseCurrency).toBe('EUR')
      const people = await target.collection('identities').find({}).toArray()
      expect(people.map(p => String(p._id)).sort()).toEqual([String(s.ana.person._id), String(s.boris.person._id)].sort())
      for (const p of people) {
        expect(Object.keys(p).every(k => (PEOPLE_FIELDS as readonly string[]).includes(k))).toBe(true)
        expect(p.password).toBeUndefined()
        expect(p.oauthProviders).toBeUndefined()
        expect(p.lastOrgId).toBeUndefined()
      }

      // Only into an empty org.
      const again = await captureRejection(importMoveBundle(target as any, s.orgId, path))
      expect(String(again?.message)).toContain('only into an empty org')
    } finally {
      await target.dropDatabase()
    }
  }, 60_000)

  it('a copy changed on the way, or carrying a password, is refused', async () => {
    const s = await shop()
    const path = join(scratch, `bundle-${n}.ndjson.zst`)
    await writeMoveBundle(db(), s.orgId, path)
    const lines = zlib.zstdDecompressSync(readFileSync(path)).toString('utf8').split('\n')
    const rewrite = (to: string, f: (l: string) => string) => writeFileSync(to, zlib.zstdCompressSync(Buffer.from(lines.map(f).join('\n'))))

    const tampered = join(scratch, `tampered-${n}.ndjson.zst`)
    rewrite(tampered, l => l.replace('Typed Ltd', 'Typed Ltb'))
    const forged = join(scratch, `forged-${n}.ndjson.zst`)
    rewrite(forged, l => (l.includes('"tokenVersion"') && l.includes('@move.test') ? l.replace('{"_id"', '{"password":"$argon2id$x","_id"') : l))

    for (const [file, why] of [[tampered, 'does not match its own digests: contacts'], [forged, 'carries password']]) {
      const target = mongoose.connection.getClient().db(`${db().databaseName}-bad-${++n}`)
      try {
        const err = await captureRejection(importMoveBundle(target as any, s.orgId, file))
        expect(String(err?.message)).toContain(why)
      } finally {
        await target.dropDatabase()
      }
    }
  }, 60_000)
})

describe('preflight (FR-20.79 step 1)', () => {
  it('names everything that stands in the way, at once', async () => {
    const s = await shop()
    const check = async (allow: string[] = s.allow, busy = 0) => {
      const r = await preflightMove(String(s.orgId), s.nodeId, allow, busy)
      return { ok: r.ok, failed: r.checks.filter(c => !c.ok).map(c => c.name), missing: r.missingCredentials.map(m => m.identityId) }
    }
    expect(await check()).toEqual({ ok: true, failed: [], missing: [String(s.boris.person._id)] })
    // Boris has no local credential, and nobody said that is all right.
    expect((await check([])).failed).toEqual(['credentials'])
    expect((await check(s.allow, 1)).failed).toEqual(['no_fiscal_command'])

    // FR-25 §3.11: a company's books and payroll stay on lgrai.app. A branch moves like any org.
    await Org.collection.updateOne({ _id: s.orgId }, { $set: { 'settings.accounting.books': { mode: 'books' } } })
    expect((await check()).failed).toEqual(['not_books'])
    // FR-25 R7: a store keeping its share of split books keeps them there too, home of the split or not.
    for (const homeOrgId of [s.orgId, new mongoose.Types.ObjectId()]) {
      await Org.collection.updateOne({ _id: s.orgId }, { $set: { 'settings.accounting.books': { mode: 'books', split: { homeOrgId } } } })
      expect((await check()).failed).toEqual(['not_books'])
    }
    await Org.collection.updateOne({ _id: s.orgId }, { $set: { 'settings.accounting.books': { mode: 'branch' } } })
    expect((await check()).failed).toEqual([])
    // #1718: a store whose books another org keeps moves as a shop alone: whatever part of the books is left refuses it.
    const left: [string, Record<string, unknown>][] = [
      ['journalentries', { sourceModule: 'plusminus' }], ['journalentries', { ledger: 'shadow' }], ['accountinganalytics', { path: 'X' }], ['vatregisterentries', { period: '202501' }],
      ['taxreturns', { kind: 'vat' }], ['postingrules', { code: 'x' }], ['productgroupmaps', { source: 'learned' }], ['groupcostoverrides', { unitCost: 1 }],
    ]
    for (const [name, row] of left) {
      const { insertedId } = await db().collection(name).insertOne({ orgId: s.orgId, ...row })
      expect([name, (await check()).failed]).toEqual([name, ['not_books']])
      await db().collection(name).deleteOne({ _id: insertedId })
    }
    // Its own chart is no company's books.
    await db().collection('accounts').insertOne({ orgId: s.orgId, code: '1' })
    expect((await check()).failed).toEqual([])
    await db().collection('accounts').deleteMany({ orgId: s.orgId })
    await Org.collection.updateOne({ _id: s.orgId }, { $unset: { 'settings.accounting.books': 1 } })

    await db().collection('possessions').insertOne({ orgId: s.orgId, status: 'open' })
    await db().collection('backgroundtasks').insertOne({ orgId: s.orgId, status: 'processing' })
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { linkLevel: 'control', 'health.at': new Date(Date.now() - 10 * 60_000) }, $unset: { sealKey: 1 } })
    await db().collection('node_presence').updateMany({ nodeId: s.nodeId }, { $set: { heartbeatAt: new Date(Date.now() - 5 * 60_000) } })
    expect((await check()).failed.sort()).toEqual(['connected', 'full', 'healthy', 'no_job_running', 'no_till_open', 'seal_key'].sort())
  }, 60_000)

  it('a person whose local credential was removed (its tombstone, B39) is missing one', async () => {
    const s = await shop()
    const missing = async () => (await preflightMove(String(s.orgId), s.nodeId, s.allow)).missingCredentials.map(m => m.identityId).sort()
    expect(await missing()).toEqual([String(s.boris.person._id)])
    await OnpremCredential.updateMany({ identityId: s.ana.person._id }, { $set: { removedAt: new Date() }, $unset: { verifier: 1 } })
    expect(await missing()).toEqual([String(s.ana.person._id), String(s.boris.person._id)].sort())
  }, 60_000)

  // #453: a master older than what the org holds would read it by older rules.
  it("the server's version: the minimum, and FR-23's documents need 0.1.9", async () => {
    const s = await shop()
    const failed = async () => (await preflightMove(String(s.orgId), s.nodeId, s.allow, 0)).checks.filter(c => !c.ok)
    const runs = (app: string) => ServerNode.updateOne({ _id: s.nodeId }, { $set: { 'health.versions.app': app } })

    await runs('0.1.7')
    expect(await failed()).toEqual([])

    // A receipt for an invoice: 0.1.7 reads it as one more sale.
    await db().collection('invoices').insertOne({ orgId: s.orgId, type: 'payment_receipt', invoiceNumber: 'PR-1' })
    const old = await failed()
    expect(old.map(c => c.name)).toEqual(['version'])
    expect(old[0].detail).toContain('0.1.9')
    // server-v0.1.8 was cut before FR-23 merged: it reads the receipt as 0.1.7 does.
    await runs('0.1.8')
    expect((await failed()).map(c => c.name)).toEqual(['version'])
    await runs('0.1.9')
    expect(await failed()).toEqual([])

    // Below the minimum global talks to, whatever the org holds.
    const was = config.node.minMasterVersion
    ;(config.node as any).minMasterVersion = '0.2.0'
    try {
      expect((await failed()).map(c => c.name)).toEqual(['version'])
    } finally {
      ;(config.node as any).minMasterVersion = was
    }
  }, 60_000)
})

/** The preflight's line about the server's old copy of the org: the one that carries a `code`. */
const oldCopy = async (s: Shop) => (await preflightMove(String(s.orgId), s.nodeId, s.allow, 0)).checks.find(c => c.code) as any
/** The title the page shows for a line, in English. */
const en = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', 'en.json'), 'utf8')).servers.move.check[name]

describe('a server that held the org before (B31)', () => {
  it('the preflight says what a take-over replaces, and a refusal is said before anything freezes', async () => {
    const s = await shop()
    // Nothing of this server on record: nothing to say.
    expect(await oldCopy(s)).toBeUndefined()

    await recorded(s, 'to_master', 'global', s.nodeId, 20)
    const back = await recorded(s, 'to_global', s.nodeId, 'global', 10, { verified: verifiedCopy() })
    expect(await oldCopy(s)).toMatchObject({ name: 'take_over', ok: true, code: 'take_over' })
    expect((await preflightMove(String(s.orgId), s.nodeId, s.allow, 0)).ok).toBe(true)
    for (const said of ['is replaced by', 'No file is deleted', 'enter them there again', 'records the last numbers']) expect(en('take_over')).toContain(said)
    // K5: the line speaks from lgrai.app's record, which cannot know what is still there: after a take-over that
    // failed past its licence the server holds none of the copy, and the record still offers the take-over.
    for (const said of ["lgrai.app's record says", 'Whatever of that copy is still']) expect(en('take_over')).toContain(said)
    expect(en('take_over')).not.toContain('keeps an old copy')
    expect((await oldCopy(s)).detail).toContain("lgrai.app's record says")

    // A move back confirmed before lgrai.app kept what it verified.
    await OrgMove.updateOne({ _id: back._id }, { $unset: { verified: '' } })
    const refused = await oldCopy(s)
    expect(refused).toMatchObject({ name: 'old_copy_digests_not_kept', ok: false, code: 'digests_not_kept' })
    expect(en(refused.name)).toContain("can remove the old copy on the server's own Server page")
    expect((await captureRejection(startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)))?.code).toBe('preflight_failed')
    expect(await OrgMove.countDocuments({ orgId: s.orgId, kind: 'to_master', state: { $ne: 'done' } })).toBe(0)
    forgetAllHomes()
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: 'global', state: 'active' })
  }, 60_000)

  // R7: an older server ignores what a take-over would carry and refuses its old copy at the import, after
  // the org froze. So it is offered nothing, and the cloud tells the versions apart by what the server reports.
  it('a take-over is offered only to a release that can do it, by the version the server reports', async () => {
    const s = await shop()
    await recorded(s, 'to_master', 'global', s.nodeId, 20)
    await recorded(s, 'to_global', s.nodeId, 'global', 10, { verified: verifiedCopy() })
    const runs = (app: string) => ServerNode.updateOne({ _id: s.nodeId }, { $set: { 'health.versions.app': app } })

    await runs('0.1.16')
    const refused = await oldCopy(s)
    expect(refused).toMatchObject({ name: 'old_copy_version', ok: false, code: 'version' })
    expect(refused.detail).toContain('0.1.16')
    expect(refused.detail).toContain('0.1.17')
    expect((await captureRejection(startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)))?.code).toBe('preflight_failed')
    expect(await OrgMove.countDocuments({ orgId: s.orgId, kind: 'to_master', state: { $ne: 'done' } })).toBe(0)

    await runs('0.1.17')
    expect(await oldCopy(s)).toMatchObject({ name: 'take_over', ok: true, code: 'take_over' })
    // A refusal of the record stays that refusal, whatever the server runs.
    await recorded(s, 'promote', s.nodeId, 'global', 5)
    await runs('0.1.16')
    expect(await oldCopy(s)).toMatchObject({ name: 'old_copy_ended_in_promotion', ok: false, code: 'ended_in_promotion' })
    // The first release CUT with the take-over: its cut confirms it (see master-version.ts).
    expect(masterVersion.TAKE_OVER_MASTER_VERSION).toBe('0.1.17')
  }, 60_000)

  it('a take-over move stores what the server needs, and its view carries it; a plain move carries nothing new', async () => {
    const s = await shop()
    // A plain move first: nothing of this server on record.
    const plain: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    expect(plain.takeOver).toBeUndefined()
    const plainView: any = (await movesForNode(s.nodeId)).find(v => v.id === String(plain._id))
    expect(Object.keys(plainView).sort()).toEqual(['epochFrom', 'epochTo', 'id', 'kind', 'orgId', 'startedBy', 'state'])
    await abortMove(String(plain._id), 'a plain move, aborted')

    // The org went there and came back: the move back's flip left the home here at epoch 2.
    await recorded(s, 'to_master', 'global', s.nodeId, 20)
    const back = await recorded(s, 'to_global', s.nodeId, 'global', 10, { verified: verifiedCopy() })
    await OrgHome.updateOne({ orgId: s.orgId }, { $set: { home: 'global', epoch: 2, state: 'active' } }, { upsert: true })
    forgetAllHomes()
    const move: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    const carried = { moveBackId: String(back._id), epoch: 2, digests: verifiedCopy().digests, lineVersion: HOME_LINE_VERSION }
    expect(move).toMatchObject({ kind: 'to_master', epochFrom: 2, epochTo: 3 })
    expect({ ...move.takeOver, moveBackId: String(move.takeOver?.moveBackId) }).toEqual(carried)
    const view: any = (await movesForNode(s.nodeId)).find(v => v.id === String(move._id))
    expect(view.takeOver).toEqual(carried)
    // What the server reads is plain data: it travels as JSON.
    expect(JSON.parse(JSON.stringify(view)).takeOver).toEqual(carried)
  }, 60_000)

  // The page titles each line by its name: a missing key would render literally.
  it('its words are in all four languages: the take-over, and each refusal', () => {
    const dir = join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales')
    const names = ['take_over', ...['no_record', 'ended_in_promotion', 'digests_not_kept', 'tenure_open', 'version'].map(c => `old_copy_${c}`)]
    for (const lang of ['en', 'bg', 'de', 'mk']) {
      const check = JSON.parse(readFileSync(join(dir, `${lang}.json`), 'utf8')).servers.move.check
      expect({ lang, missing: names.filter(k => typeof check[k] !== 'string') }).toEqual({ lang, missing: [] })
    }
  })

  // K4: a refusal's words follow what a new move can do. Permanent: a new move is refused the same way for as long as
  // the old copy is there, so its words name the way on: an administrator of the organisation removes the old copy on
  // the server's own Server page, and a new move is then a plain one. Retryable: what happened and that nothing was
  // removed, never the removal, since a new move can pass without it.
  it("each refusal on the take-over's path, with its kind, says what a new move can do", () => {
    const WAY_ON = /remove (this server's|the) old copy on the server's own Server page/
    const AGAIN = /cannot take the organi[sz]ation again in this release/
    const P = 'permanent', R = 'retryable'
    // The server's, refused at its take-over: their words in English.
    const server = { home_row: P, no_record: P, not_left: P, no_digests: P, records_differ: P, line_version: P, copy_changed: P, no_seal_key: R, download: R, error: R, malformed_id: R }
    expect({ ...TAKE_OVER_REFUSALS }).toEqual(server)
    for (const [code, kind] of Object.entries(server)) {
      const words = refusalWords(code as keyof typeof server)
      expect({ code, carries: WAY_ON.test(words), again: AGAIN.test(words), removed: words.startsWith('nothing was removed') }).toEqual({ code, carries: kind === P, again: false, removed: true })
    }
    // lgrai.app's, refused at the preflight before anything freezes: a line of the page in four languages. After a
    // promotion the server fences the organisation, and the removal refuses a fenced home: that one names no way on
    // and says that the server cannot take the organisation again.
    const cloud = { no_record: P, ended_in_promotion: P, digests_not_kept: P, tenure_open: P, version: R }
    const wayOn = (code: string) => cloud[code as keyof typeof cloud] === P && code !== 'ended_in_promotion'
    expect(Object.keys(TENURE_REFUSED).sort()).toEqual(Object.keys(cloud).filter(c => c !== 'version').sort())
    for (const [code, reason] of Object.entries(TENURE_REFUSED)) {
      expect({ code, carries: WAY_ON.test(reason), again: AGAIN.test(reason) }).toEqual({ code, carries: wayOn(code), again: !wayOn(code) })
    }
    const version = masterVersion.takeOverVersionRefusal({ health: { versions: { app: '0.1.9' } } }) ?? ''
    expect({ carries: WAY_ON.test(version), update: version.includes('update') }).toEqual({ carries: false, update: true })
    // The way on is the last sentence of a line that names it, word for word the same in those lines of a language.
    const wayOf = (line: string) => line.slice(line.lastIndexOf('. ') + 2)
    const enWay = wayOf(en('old_copy_no_record'))
    for (const [code, kind] of Object.entries(cloud)) {
      const words = en(`old_copy_${code}`)
      const cause = words.endsWith(` ${enWay}`) ? words.slice(0, -enWay.length) : words
      // K2: only the retryable one tells a person to update before the move: a permanent one has nothing an update
      // could change, and names an update only as what a server needs before its page offers the removal.
      expect({ code, carries: WAY_ON.test(words), again: AGAIN.test(words), update: /updat/i.test(cause) })
        .toEqual({ code, carries: wayOn(code), again: kind === P && !wayOn(code), update: kind === R })
    }
    const dir = join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales')
    for (const lang of ['en', 'bg', 'de', 'mk']) {
      const check = JSON.parse(readFileSync(join(dir, `${lang}.json`), 'utf8')).servers.move.check
      expect({ lang, missing: Object.keys(cloud).map(c => `old_copy_${c}`).filter(k => typeof check[k] !== 'string' || !check[k]) }).toEqual({ lang, missing: [] })
      const lines = Object.keys(cloud).filter(wayOn).map(c => String(check[`old_copy_${c}`]))
      const way = wayOf(lines[0])
      const ends = lines.every(line => line.endsWith(` ${way}`))
      const holds = Object.keys(cloud).filter(c => !wayOn(c)).filter(c => String(check[`old_copy_${c}`]).includes(way))
      expect({ lang, lines: lines.length, ends, long: way.length > 80, holds }).toEqual({ lang, lines: 3, ends: true, long: true, holds: [] })
    }
  })
})

describe("global's move (FR-20.79 steps 2–5)", () => {
  it('freezes the org, builds the copy once the home cache has run out, and flips on equal digests', async () => {
    const s = await shop()
    const now = new Date()
    await db().collection('desktopenrollmentcodes').insertOne({ orgId: s.orgId, usedAt: null, expiresAt: new Date(now.getTime() + 3600_000) })
    await db().collection('desktopenrollmentkeys').insertOne({ orgId: s.orgId, revokedAt: null })
    await db().collection('mirror_state').insertOne({ orgId: s.orgId, nodeId: 'an-old-chain', watermark: 9, chainHash: 'f'.repeat(64) })

    const move: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    expect(move).toMatchObject({ state: 'freezing', from: 'global', to: s.nodeId, epochFrom: 0, epochTo: 1 })
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: 'global', state: 'freezing' })
    // Written before the freeze, so it travels in the copy.
    expect(await AuditLog.countDocuments({ orgId: s.orgId, entityType: 'org_move' })).toBe(1)
    // Frozen: the org's data is not written here any more.
    const refused = await captureRejection(createTestContact(s.orgId, { companyName: 'Written while frozen' }))
    expect(refused?.name).toBe('HomeElsewhereError')
    // One live move per org.
    const second = await captureRejection(startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow))
    expect(second).toBeInstanceOf(MoveError)
    expect(second.statusCode).toBe(409)

    // No pod may still act on a cached "home is here": the copy waits.
    expect(await moveTick(new Date())).toBe(0)
    const t = new Date(Date.now() + 2 * HOME_CACHE_MS + 1_000)
    expect(await moveTick(t)).toBe(1)
    const built: any = await OrgMove.findById(move._id).lean()
    expect(built.state).toBe('copying')
    expect(built.bundle).toMatchObject({ people: 2, credentials: 1 })
    expect(built.steps.map((x: any) => x.name)).toEqual(['preflight', 'freeze', 'revoke_enrollment', 'copy'])
    expect(await db().collection('desktopenrollmentcodes').countDocuments({ orgId: s.orgId, expiresAt: { $gt: t } })).toBe(0)
    expect(await db().collection('desktopenrollmentkeys').countDocuments({ orgId: s.orgId, revokedAt: null })).toBe(0)

    const [view] = await movesForNode(s.nodeId)
    expect(view).toMatchObject({ id: String(move._id), state: 'copying', epochTo: 1, bundle: { sha256: built.bundle.sha256 }, files: { sha256: built.files.sha256 } })
    expect(await movesForNode('master-someoneelse0000000')).toEqual([])
    const paths = await copyFor(s.nodeId, String(move._id))
    expect(existsSync(paths.bundle) && existsSync(paths.files)).toBe(true)

    // The master's import, into a database of its own: the credential opens only with its key.
    const target = mongoose.connection.getClient().db(`${db().databaseName}-master-${n}`)
    try {
      const imported = await importMoveBundle(target as any, s.orgId, paths.bundle, {
        applyCredentials: async xs => {
          const live = xs.filter((it: any) => JSON.parse(openSealed(s.seal.privateKey, it.sealed, credentialAad(s.nodeId, it)) ?? '{}').verifier?.startsWith('$argon2'))
          return { live: live.map((it: any) => `${it.iid}|${it.kind}`), unopened: xs.length - live.length }
        },
      })
      expect(imported.credentials).toBe(1)

      // A socket welcomed before the move pages nothing of the org: the flip welcomes it again.
      expect(await copied(s.nodeId, String(move._id), imported)).toEqual({ ok: true, epoch: 1, orgId: String(s.orgId) })
    } finally {
      await target.dropDatabase()
    }
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: s.orgId }).lean()).toMatchObject({ home: s.nodeId, epoch: 1, state: 'active' })
    expect((await Org.findById(s.orgId).lean() as any).homeEpochHighWater).toBe(1)
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: s.nodeId, state: 'active', epoch: 1 })
    expect(await db().collection('mirror_state').countDocuments({ orgId: s.orgId })).toBe(0)
    expect((await currentMove(String(s.orgId)))?.state).toBe('done')
    expect(existsSync(paths.bundle) || existsSync(paths.files)).toBe(false)

    await tickConn(s.bulk)
    expect(s.bulk.closed).toEqual([{ code: CLOSE.homeChanged, reason: 'home_changed' }])
    expect(s.interactive.closed).toEqual([])
    const fresh = await socket(s.token, 'bulk')
    await tickConn(fresh)
    expect(fresh.closed).toEqual([])
    expect(rewelcomeNode(s.nodeId)).toBe(2) // both bulk sockets this process holds
    expect(s.interactive.closed).toEqual([])

    // Past the flip there is nothing to abort, and nothing to start: the org is homed on its master.
    expect((await captureRejection(abortMove(String(move._id), 'too late')))?.code).toBe('not_abortable')
    const again = await captureRejection(startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow))
    expect(again?.code).toBe('preflight_failed')
  }, 60_000)

  it('a copy that differs, or a master missing a person, is aborted and the org unfrozen', async () => {
    const s = await shop()
    const built = await copying(s)
    const r = await copied(s.nodeId, String(built._id), { digests: { ...built.digests, contacts: { count: 1, sha256: '0'.repeat(64) } }, people: 1, credentials: 1 })
    expect(r).toEqual({ ok: false, mismatch: ['contacts', 'people'] })
    const after: any = await OrgMove.findById(built._id).lean()
    expect(after.state).toBe('aborted')
    expect(after.error).toContain('contacts, people')
    forgetAllHomes()
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: 'global', state: 'active', epoch: 0 })
    expect(existsSync(join(orgDir(s.orgId), 'backups', 'moves', built.bundle.file))).toBe(false)
    expect((await createTestContact(s.orgId, { companyName: 'Written again' })).companyName).toBe('Written again')
  }, 60_000)

  it('a flip cut short is finished by the next report, and a report after the flip is answered, not refused', async () => {
    const s = await shopWithCopy()
    // This process died after marking the move verifying, before the flip.
    await OrgMove.updateOne({ _id: s.built._id }, { $set: { state: 'verifying' } })
    expect(await copied(s.nodeId, String(s.built._id), s.report)).toEqual({ ok: true, epoch: 1, orgId: String(s.orgId) })
    forgetAllHomes()
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: s.nodeId, epoch: 1, state: 'active' })
    // The answer was lost on the way: the master asks again, and is told it is done.
    await db().collection('mirror_state').insertOne({ orgId: s.orgId, nodeId: s.nodeId, watermark: 3, chainHash: 'a'.repeat(64) })
    expect(await copied(s.nodeId, String(s.built._id), s.report)).toEqual({ ok: true, epoch: 1, orgId: String(s.orgId) })
    // …and nothing ran twice: the chain the master's pages started is still there.
    expect(await db().collection('mirror_state').countDocuments({ orgId: s.orgId })).toBe(1)
    expect((await OrgMove.findById(s.built._id).lean() as any).steps.filter((x: any) => x.name === 'flip')).toHaveLength(1)
  }, 60_000)

  it('an abort before the flip unfreezes the org and leaves nothing else changed', async () => {
    const s = await shop()
    const move: any = await startMove(String(s.orgId), s.nodeId, { id: String(s.ana.user._id) }, s.allow)
    await abortMove(String(move._id), 'not today', { id: String(s.ana.user._id) })
    forgetAllHomes()
    expect(await homeOf(s.orgId, { fresh: true })).toMatchObject({ home: 'global', state: 'active', epoch: 0 })
    expect((await captureRejection(abortMove(String(move._id), 'twice')))?.code).toBe('not_abortable')
    // A new move can start again.
    expect((await preflightMove(String(s.orgId), s.nodeId, s.allow)).ok).toBe(true)
  }, 60_000)
})

describe("the master's side (FR-20.79 steps 3–6)", () => {
  /**
   * Global builds a move's copy; its files are kept outside the upload tree, and then this database
   * becomes the master's: empty, with the node's id and seal key and a node token for lgrai.app.
   */
  async function onTheMaster(prepare?: (s: Shop, copy: { bundle: string; files: string }) => Promise<void>, onLgrai?: (s: Shop) => Promise<void>, pastPreflight?: (s: Shop) => Promise<void>) {
    const s = await shop()
    await onLgrai?.(s)
    const built = await copying(s, pastPreflight)
    const [view] = await movesForNode(s.nodeId)
    const paths = await copyFor(s.nodeId, String(built._id))
    const bundle = join(scratch, `copy-${n}.ndjson.zst`)
    const files = join(scratch, `copy-${n}.files.ndjson.zst`)
    copyFileSync(paths.bundle, bundle)
    copyFileSync(paths.files, files)
    const digests = built.digests

    for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
    await clearCollections()
    rmSync(orgDir(s.orgId), { recursive: true, force: true })
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = s.nodeId
    forgetAllHomes()
    const tokenFile = join(scratch, `node-token-${n}.json`)
    writeFileSync(tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
    ;(config.outbox as any).tokenFile = tokenFile
    await NodeState.create({ _id: 'seal-key', value: { ...s.seal, createdAt: new Date() } } as any)
    // Both feeds had moved past these people while this server did not hold them.
    await NodeState.create({ _id: 'identity-feed', value: { cursor: `${new Date().toISOString()}|${'a'.repeat(24)}`, fullAt: new Date() } } as any)
    await NodeState.create({ _id: 'credential-feed', value: { cursor: `${new Date().toISOString()}|${'a'.repeat(24)}`, sealKey: s.seal.publicKey, fullAt: new Date() } } as any)
    await prepare?.(s, { bundle, files })

    const lgrai = { moves: [{ ...view }] as any[], answer: { ok: true, epoch: 1 } as any, calls: [] as any[], failCopied: 0, onBundle: undefined as undefined | (() => Promise<unknown>) }
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = new URL(String(input))
      lgrai.calls.push({ path: url.pathname, method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization'), body: init.body ? JSON.parse(init.body) : undefined })
      if (url.pathname === '/api/node/v1/moves') return Response.json({ moves: lgrai.moves })
      const part = url.pathname.match(/^\/api\/node\/v1\/moves\/[0-9a-f]{24}\/(bundle|files|copied|failed)$/)?.[1]
      if (part === 'bundle') {
        // What happens on the server while the copy downloads (B31: between a take-over's two proofs).
        await lgrai.onBundle?.()
        return new Response(Bun.file(bundle))
      }
      if (part === 'files') return new Response(Bun.file(files))
      if (part === 'copied') {
        if (lgrai.failCopied > 0) {
          lgrai.failCopied--
          return new Response('{}', { status: 502 })
        }
        return Response.json(lgrai.answer)
      }
      if (part === 'failed') return Response.json({ ok: true })
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch
    const tick = () => moveWorkerTick(new Date(), fetchImpl)
    const reported = (path: string) => lgrai.calls.filter(c => c.path.endsWith(path))
    return { ...s, moveId: String(built._id), digests, lgrai, tick, reported, served: { bundle, files } }
  }

  it('takes the copy with its people and their credentials, and makes the org home when lgrai.app says so', async () => {
    const m = await onTheMaster()
    expect(await m.tick()).toBe(1)
    // K7b: a first move finds no file here and keeps none: no folder, and its record says nothing of one.
    expect(existsSync(join(orgDir(m.orgId), 'backups', 'moves', `move-${m.moveId}.kept`))).toBe(false)
    expect(((await NodeState.findById(`move:${m.moveId}`).lean()) as any).value.keptFiles).toBeUndefined()
    expect(m.lgrai.calls.every(c => c.auth === 'Bearer node-token')).toBe(true)
    const [report] = m.reported('/copied')
    expect(report.body).toEqual({ digests: m.digests, people: 2, credentials: 1 })
    expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 1, state: 'frozen' })

    // The people, as who they are; a local credential that works here, and only for this org.
    const ana: any = await Identity.findById(m.ana.person._id).select('+password').lean()
    expect(ana).toMatchObject({ email: m.ana.person.email, tokenVersion: 3, isActive: true })
    expect(ana.password).toBeUndefined()
    const cred: any = await LocalCredential.findOne({ identityId: m.ana.person._id }).select('+verifier').lean()
    expect(cred).toMatchObject({ source: 'lgrai', kind: 'password', tvAtSet: 3 })
    expect(String(cred.forOrgId)).toBe(String(m.orgId))
    expect(await Bun.password.verify(LOCAL_PASSWORD, cred.verifier)).toBe(true)
    expect(readFileSync(join(orgDir(m.orgId), 'docs', 'receipt.txt'), 'utf8')).toBe('касова бележка 7')
    // The feeds run from the start: what changed while the copy travelled reaches these people.
    expect(((await NodeState.findById('identity-feed').lean()) as any).value.fullAt).toBeNull()
    expect(((await NodeState.findById('credential-feed').lean()) as any).value.fullAt).toBeNull()
    expect(existsSync(join(orgDir(m.orgId), 'backups', 'moves', `move-${m.moveId}.ndjson.zst`))).toBe(false)

    // Until lgrai.app flips, nothing more happens; then the org is home here.
    m.lgrai.moves[0].state = 'verifying'
    expect(await m.tick()).toBe(0)
    m.lgrai.moves[0].state = 'done'
    expect(await m.tick()).toBe(1)
    forgetAllHomes()
    expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: m.nodeId, epoch: 1, state: 'active' })
    expect(await AuditLog.findOne({ orgId: m.orgId, entityType: 'org_move', entityName: 'from lgrai.app' }).lean()).toBeTruthy()
    expect(await m.tick()).toBe(0)
    expect(m.reported('/copied')).toHaveLength(1)
  }, 60_000)

  it('a report lost on the way is sent again, without importing again', async () => {
    const m = await onTheMaster()
    const phase = async () => ((await NodeState.findById(`move:${m.moveId}`).lean()) as any).value.phase
    m.lgrai.failCopied = 1
    expect(await m.tick()).toBe(1)
    expect(await phase()).toBe('imported')
    expect(await m.tick()).toBe(1)
    expect(await phase()).toBe('reported')
    expect(m.reported('/bundle')).toHaveLength(1)
    expect(m.reported('/copied')).toHaveLength(2)
    expect(m.reported('/failed')).toHaveLength(0)
  }, 60_000)

  it('an abort removes what the master imported, and of the people only those it added', async () => {
    let otherOrg: unknown
    const m = await onTheMaster(async s => {
      // Boris is already here: a member of another org this server holds.
      otherOrg = new mongoose.Types.ObjectId()
      await db().collection('identities').insertOne({ _id: s.boris.person._id, email: s.boris.person.email, firstName: 'Boris', lastName: 'Shop', tokenVersion: 1, isActive: true, emailVerified: true })
      await db().collection('users').insertOne({ orgId: otherOrg, identityId: s.boris.person._id, username: 'boris-elsewhere', isActive: true })
    })
    expect(await m.tick()).toBe(1)
    // A person already held keeps their record; their tokenVersion only goes up.
    expect(((await Identity.findById(m.boris.person._id).lean()) as any).tokenVersion).toBe(4)

    m.lgrai.moves[0].state = 'aborted'
    expect(await m.tick()).toBe(1)
    expect(await orgHasData(db(), m.orgId)).toBeNull()
    expect(await Identity.exists({ _id: m.ana.person._id })).toBeNull()
    expect(await Identity.exists({ _id: m.boris.person._id })).toBeTruthy()
    expect(await db().collection('users').countDocuments({ orgId: otherOrg })).toBe(1)
    expect(await LocalCredential.countDocuments({ forOrgId: m.orgId })).toBe(0)
    expect(await OrgHome.exists({ orgId: m.orgId })).toBeNull()
    expect(await m.tick()).toBe(0)
  }, 60_000)

  it('refuses an org this server already holds, and a person whose email another holds here', async () => {
    const held = await onTheMaster(async s => {
      await db().collection('contacts').insertOne({ orgId: s.orgId, companyName: 'Already here' })
    })
    expect(await held.tick()).toBe(1)
    expect(held.reported('/failed')[0]?.body.reason).toContain('already holds data of the org')
    expect(held.reported('/bundle')).toHaveLength(0)
    expect(await OrgHome.exists({ orgId: held.orgId })).toBeNull()

    for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
    ;(config.node as any).role = saved.role
    forgetAllHomes()
    await clearCollections()
    const clash = await onTheMaster(async s => {
      await db().collection('identities').insertOne({ email: s.ana.person.email, firstName: 'Someone', lastName: 'Else', tokenVersion: 0, isActive: true, emailVerified: true })
    })
    expect(await clash.tick()).toBe(1)
    expect(clash.reported('/failed')[0]?.body.reason).toContain('the email of another person')
    expect(await orgHasData(db(), clash.orgId)).toBeNull()
    expect(await Identity.exists({ _id: clash.boris.person._id })).toBeNull() // added, then removed again
    expect(await OrgHome.exists({ orgId: clash.orgId })).toBeNull()
  }, 60_000)

  /**
   * B31: this server held the org before and moved it back. The copy its move back left is here, read-only: the
   * home row is lgrai.app's at the move back's epoch, and this server's record of that move back keeps the digests
   * it left with. lgrai.app's next move here carries what it verified at that move back.
   */
  /** `onLgrai` runs on lgrai.app before it builds the copy; `pastPreflight` after its preflight (`copying`). */
  async function onTheMasterAgain(onLgrai?: (s: Shop) => Promise<void>, pastPreflight?: (s: Shop) => Promise<void>) {
    const back = String(new mongoose.Types.ObjectId())
    let kept: Record<string, { count: number; sha256: string }> = {}
    const m = await onTheMaster(async (s, copy) => {
      await importMoveBundle(db(), s.orgId, copy.bundle, { applyCredentials: async xs => ({ live: xs.map(String), unopened: 0 }) })
      kept = await homeDigests(db(), s.orgId)
      await OrgHome.create({ orgId: s.orgId, home: 'global', epoch: 2, state: 'active', since: new Date() } as any)
      await NodeState.create({ _id: `move:${back}`, value: { phase: 'left', at: new Date(), digests: kept } } as any)
    }, onLgrai, pastPreflight)
    Object.assign(m.lgrai.moves[0], { epochFrom: 2, epochTo: 3, takeOver: { moveBackId: back, epoch: 2, digests: kept, lineVersion: HOME_LINE_VERSION } })
    forgetAllHomes()
    const phase = async () => ((await NodeState.findById(`move:${m.moveId}`).lean()) as any)?.value
    /** Refused in `words`, before anything was removed: the copy is `before`, its home row `row`, after `downloads` of the copy. */
    const refusedKeeping = async (words: string, before: unknown, row: Record<string, unknown> = { home: 'global', epoch: 2, state: 'active' }, downloads = 0) => {
      const reason = m.reported('/failed')[0]?.body.reason
      expect(reason).toContain(words)
      expect(reason).toContain('nothing was removed')
      // lgrai.app takes at most 500 characters of a reason: a longer one would be refused every round.
      expect(reason.length).toBeLessThanOrEqual(500)
      expect(m.reported('/bundle')).toHaveLength(downloads)
      expect(existsSync(join(orgDir(m.orgId), 'backups', 'moves', `move-${m.moveId}.ndjson.zst`))).toBe(false)
      expect((await phase())?.phase).toBe('refused')
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject(row)
      expect(await homeDigests(db(), m.orgId)).toEqual(before as any)
    }
    /** The same move asked again from the start, as if this server had never seen it. */
    const afresh = async () => {
      await NodeState.deleteOne({ _id: `move:${m.moveId}` })
      m.lgrai.calls.length = 0
    }
    return { ...m, back, kept, phase, refusedKeeping, afresh }
  }

  /**
   * B42: an administrator removes the copy this server's move back left (old-copy-removal.service). A move here that
   * arrives meanwhile waits until the removal has ended: it reports nothing and writes no phase. Then the path is
   * chosen as before: a take-over while the copy is still here, a plain move once it is gone.
   */
  describe('a move here while the old copy is being removed (B42)', () => {
    const WAITS = "an administrator is removing this server's old copy of the organization; the move goes on when that has ended"
    /** A removal of the old copy here in `phase`, its record as the removal service writes it. */
    const removal = async (orgId: unknown, phase: string, more: Record<string, unknown> = {}) => {
      const requestId = String(new mongoose.Types.ObjectId())
      const _id = `old-copy:${String(orgId)}:${requestId}`
      await NodeState.updateOne({ _id }, { $set: { value: { orgId: String(orgId), requestId, seq: 1, phase, at: new Date(), ...more } } }, { upsert: true })
      return _id
    }

    it('waits while a removal is requested: nothing is reported, no phase is written, and the wait keeps its start', async () => {
      const m = await onTheMasterAgain()
      const before = await homeDigests(db(), m.orgId)
      await removal(m.orgId, 'requested')
      await m.tick()
      expect(m.reported('/failed')).toHaveLength(0)
      expect(m.reported('/bundle')).toHaveLength(0)
      const first = await m.phase()
      expect(first?.phase).toBeUndefined()
      expect(first?.waiting).toEqual({ on: 'old_copy_removal', since: expect.any(Date), detail: WAITS })
      await m.tick()
      expect(m.reported('/failed')).toHaveLength(0)
      expect((await m.phase())?.waiting).toEqual(first.waiting)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
      expect(await homeDigests(db(), m.orgId)).toEqual(before)
    }, 60_000)

    /** A removal past its licence: its record `removing`, and the home row fenced for it, as the removal's fence leaves them. */
    const removing = async (orgId: unknown) => {
      const id = await removal(orgId, 'removing', { localEpoch: 2, removingAt: new Date() })
      await OrgHome.collection.updateOne({ orgId: new mongoose.Types.ObjectId(String(orgId)) }, { $set: { state: 'frozen', fencedBy: id } })
      forgetAllHomes()
      return id
    }
    const rowOf = (orgId: unknown) => OrgHome.collection.findOne({ orgId: new mongoose.Types.ObjectId(String(orgId)) })

    it('waits while the copy is being removed, and leaves the fence of the removal as it is', async () => {
      const m = await onTheMasterAgain()
      const id = await removing(m.orgId)
      await m.tick()
      expect(m.reported('/failed')).toHaveLength(0)
      expect(m.reported('/bundle')).toHaveLength(0)
      expect(await m.phase()).toEqual({ waiting: { on: 'old_copy_removal', since: expect.any(Date), detail: WAITS } })
      expect(await rowOf(m.orgId)).toMatchObject({ home: 'global', epoch: 2, state: 'frozen', fencedBy: id })
    }, 60_000)

    it("goes on as a plain move once the removal's round has removed the copy and lifted the fence", async () => {
      const m = await onTheMasterAgain()
      const id = await removing(m.orgId)
      await m.tick()
      expect((await m.phase())?.waiting?.on).toBe('old_copy_removal')
      // The report of the removal is refused here: the round logs it and asks again later; the removal has ended.
      const refusing = (async () => Response.json({}, { status: 503 })) as unknown as typeof fetch
      expect(await oldCopyRound(new Date(), refusing)).toEqual({ decided: 0, removed: 1 })
      expect((await NodeState.findById(id).lean())?.value).toMatchObject({ phase: 'removed', liftedAt: expect.any(Date) })
      expect(await rowOf(m.orgId)).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
      expect(await orgHasData(db(), m.orgId)).toBeNull()
      await m.tick()
      expect(m.reported('/failed')).toHaveLength(0)
      const at = await m.phase()
      // A take-over's phase carries `takeOver` from its first write on; a plain move's never does.
      expect(at).toMatchObject({ phase: 'reported', people: [], rowBefore: { epoch: 2 } })
      expect(at.takeOver).toBeUndefined()
      expect(at.waiting).toBeUndefined()
      expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 3, state: 'frozen' })
    }, 60_000)

    it('goes on as a take-over, as before, once the removal was refused and the copy is still here', async () => {
      const m = await onTheMasterAgain()
      const id = await removal(m.orgId, 'requested')
      await m.tick()
      expect((await m.phase())?.waiting?.on).toBe('old_copy_removal')
      // As the removal's round refuses it when lgrai.app says that a move of the org is under way.
      await NodeState.updateOne({ _id: id }, { $set: { 'value.phase': 'refused', 'value.decidedAt': new Date(), 'value.refusal': { code: 'moving' } } })
      await m.tick()
      expect(m.reported('/failed')).toHaveLength(0)
      const at = await m.phase()
      expect(at).toMatchObject({ phase: 'reported', takeOver: { moveBackId: m.back, epoch: 2 }, licence: { at: expect.any(Date) } })
      expect(at.waiting).toBeUndefined()
      expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 3, state: 'frozen' })
    }, 60_000)
  })

  describe('a second move here, after a move back (B31)', () => {
    it("is a take-over when its own records agree: after the licence the old copy goes, and only lgrai.app's is here", async () => {
      const m = await onTheMasterAgain()
      // The old copy as the move back left it: a contact lgrai.app deleted since, and no Boris, who joined since.
      await db().collection('contacts').insertOne({ orgId: m.orgId, companyName: 'Only in the old copy' })
      await db().collection('users').deleteMany({ orgId: m.orgId, identityId: m.boris.person._id })
      await Identity.deleteOne({ _id: m.boris.person._id })
      const kept = await homeDigests(db(), m.orgId)
      m.lgrai.moves[0].takeOver.digests = kept
      await NodeState.updateOne({ _id: `move:${m.back}` }, { $set: { 'value.digests': kept } })
      // Each phase from the licence on keeps what lgrai.app sent and the licence: read as written, and after each round.
      const carries = { takeOver: { moveBackId: m.back, epoch: 2, lineVersion: HOME_LINE_VERSION }, licence: { at: expect.any(Date) } }
      const writes = spyOn(NodeState, 'updateOne')
      try {
        m.lgrai.failCopied = 1
        expect(await m.tick()).toBe(1)
        expect(m.reported('/failed')).toHaveLength(0)
        expect(await m.phase()).toMatchObject({ phase: 'imported', copy: { digests: m.digests }, ...carries })
        expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
        expect(await db().collection('contacts').countDocuments({ orgId: m.orgId, companyName: 'Only in the old copy' })).toBe(0)
        expect(await Identity.exists({ _id: m.boris.person._id })).toBeTruthy()
        expect(existsSync(join(orgDir(m.orgId), 'backups', 'moves', `move-${m.moveId}.ndjson.zst`))).toBe(false)
        forgetAllHomes()
        expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 3, state: 'frozen' })

        expect(await m.tick()).toBe(1)
        expect(await m.phase()).toMatchObject({ phase: 'reported', ...carries })
        m.lgrai.moves[0].state = 'done'
        expect(await m.tick()).toBe(1)
        expect(await m.phase()).toMatchObject({ phase: 'active', ...carries })
        // K7b: no file here held other bytes than lgrai.app's: no folder, and the record says nothing of one, as a first move's.
        expect(existsSync(join(orgDir(m.orgId), 'backups', 'moves', `move-${m.moveId}.kept`))).toBe(false)
        expect((await m.phase()).keptFiles).toBeUndefined()

        const written = writes.mock.calls.filter(([f]: any) => f?._id === `move:${m.moveId}`).map(([, u]: any) => u.$set.value ?? { phase: u.$set['value.phase'] })
        const licensed = written.slice(written.findIndex(v => v.phase === 'removing'))
        expect(licensed.map(v => v.phase)).toEqual(['removing', 'importing', 'imported', 'reported', 'active'])
        // (Bun's toMatchObject writes a matched `expect.any` into what it received: these values share their licence.)
        for (const v of licensed.slice(1)) {
          expect(v.takeOver).toMatchObject(carries.takeOver)
          expect(v.licence?.at).toBeInstanceOf(Date)
        }
      } finally {
        writes.mockRestore()
      }
      forgetAllHomes()
      expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: m.nodeId, epoch: 3, state: 'active' })
      // The org's own record of the arrival says what it replaced.
      expect(await AuditLog.findOne({ orgId: m.orgId, entityType: 'org_move', entityName: `from lgrai.app, replacing the copy of the move back ${m.back}` }).lean()).toBeTruthy()
    }, 90_000)

    it('a cloud that sends no take-over finds the copy refused as before', async () => {
      const m = await onTheMasterAgain()
      delete m.lgrai.moves[0].takeOver
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')[0]?.body.reason).toBe('this server already holds data of the org')
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
      expect(await homeDigests(db(), m.orgId)).toEqual(m.kept)
    }, 60_000)

    it('refuses in its own words, removing nothing, when the row here is not what the move back left', async () => {
      const m = await onTheMasterAgain()
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { epoch: 5 } })
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('at epoch 5', m.kept, { home: 'global', epoch: 5, state: 'active' })
    }, 60_000)

    it("refuses when this server has no record of that move back, or its record does not agree with lgrai.app's", async () => {
      const m = await onTheMasterAgain()
      const record = `move:${m.back}`
      await NodeState.deleteOne({ _id: record })
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping(`no record of lgrai.app's move back ${m.back}`, m.kept)

      // Aborted here: it never left.
      await m.afresh()
      await NodeState.create({ _id: record, value: { phase: 'unfrozen', at: new Date() } } as any)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('unfrozen', m.kept)

      // Left by a release that kept no digests with it: no proof of what it left, and the way on is to remove the old copy.
      await m.afresh()
      await NodeState.updateOne({ _id: record }, { $set: { value: { phase: 'left', at: new Date() } } })
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('holds no proof of what it left', m.kept)
      expect(m.reported('/failed')[0].body.reason).toContain("can remove this server's old copy on the server's own Server page")
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'no_digests' })

      await m.afresh()
      await NodeState.updateOne({ _id: record }, { $set: { 'value.digests': { ...m.kept, contacts: { count: 1, sha256: 'c'.repeat(64) } } } })
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping("differs from lgrai.app's in contacts", m.kept)

      // Different everywhere: the words are cut to fit, and still say that nothing was removed.
      await m.afresh()
      const everywhere = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`collection_${i}`, { count: 1, sha256: 'd'.repeat(64) }]))
      await NodeState.updateOne({ _id: record }, { $set: { 'value.digests': everywhere } })
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping("differs from lgrai.app's in", m.kept)
    }, 60_000)

    // R4: a cloud restored from its own backup names an earlier move back, and reuses the epochs after it.
    it('a cloud whose record lost a move cannot license a removal: the row here is a later move back\'s', async () => {
      const m = await onTheMasterAgain()
      // This server's second tenure, and the move back that ended it, after the one lgrai.app still names.
      await db().collection('contacts').insertOne({ orgId: m.orgId, companyName: 'Written in the second tenure' })
      const later = await homeDigests(db(), m.orgId)
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { epoch: 4 } })
      await NodeState.create({ _id: `move:${new mongoose.Types.ObjectId()}`, value: { phase: 'left', at: new Date(), digests: later } } as any)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('at epoch 4', later, { home: 'global', epoch: 4, state: 'active' })
    }, 60_000)

    // R5: lgrai.app's digests made by another version of the line would make an unchanged copy look changed.
    it('refuses digests made by another version of the line for that reason, before the copy is compared, and puts the row back', async () => {
      const m = await onTheMasterAgain()
      m.lgrai.moves[0].takeOver.lineVersion = HOME_LINE_VERSION + 1
      // A copy that also changed is refused for the version: read another way, it proves nothing either way.
      await db().collection('contacts').insertOne({ orgId: m.orgId, companyName: 'Written after the move back' })
      const before = await homeDigests(db(), m.orgId)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping(`line version ${HOME_LINE_VERSION + 1}`, before)
      expect(m.reported('/failed')[0].body.reason).not.toContain('changed')
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'line_version' })
    }, 60_000)

    // The first proof: after the freeze, before anything is downloaded. It refuses early, and licenses nothing.
    it('refuses a copy written to since the move back, naming the collection, and puts the row back', async () => {
      const m = await onTheMasterAgain()
      // A raw write the home gate never saw (a shell, a hand-run script, a restore): as many documents, one changed.
      await db().collection('contacts').updateOne({ orgId: m.orgId }, { $set: { companyName: 'Changed after the move back' } })
      const before = await homeDigests(db(), m.orgId)
      expect(before.contacts.count).toBe(m.kept.contacts.count)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in contacts', before)
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'copy_changed' })
    }, 60_000)

    // R1, the licence: after both downloads the copy is proven again, and only then is `removing` written.
    it('refuses a copy written to between the first proof and the second, removing nothing', async () => {
      const m = await onTheMasterAgain()
      let before: unknown
      m.lgrai.onBundle = async () => {
        await db().collection('contacts').updateOne({ orgId: m.orgId }, { $set: { companyName: 'Changed during the download' } })
        before = await homeDigests(db(), m.orgId)
      }
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in contacts', before, undefined, 1)
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'copy_changed' })
    }, 60_000)

    it('a download whose hash is wrong removes nothing', async () => {
      const m = await onTheMasterAgain()
      m.lgrai.moves[0].bundle = { ...m.lgrai.moves[0].bundle, sha256: 'e'.repeat(64) }
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('another sha256', m.kept, undefined, 1)
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'download' })
      // K4: a new move can pass, so the words never say that this server cannot take the org again.
      expect(m.reported('/failed')[0].body.reason).not.toContain('cannot take')
    }, 60_000)

    it('of two processes at the licence, exactly one writes it', async () => {
      const moveId = String(new mongoose.Types.ObjectId())
      const T = { moveBackId: String(new mongoose.Types.ObjectId()), epoch: 2, digests: {}, lineVersion: HOME_LINE_VERSION }
      await NodeState.create({ _id: `move:${moveId}`, value: { phase: 'takingOver', at: new Date(), people: [], takeOver: T } } as any)
      const both = await Promise.all([moveWorker.writeTakeOverLicence(moveId, T), moveWorker.writeTakeOverLicence(moveId, T)])
      expect(both.filter(Boolean)).toHaveLength(1)
      expect(((await NodeState.findById(`move:${moveId}`).lean()) as any).value).toMatchObject({ phase: 'removing', takeOver: T, licence: { at: expect.any(Date) } })
      expect(await moveWorker.writeTakeOverLicence(moveId, T)).toBe(false)
    })

    /** Stopped after the freeze and before the licence: the row frozen for this move, its phase noted. */
    const stoppedBeforeTheLicence = async (m: Awaited<ReturnType<typeof onTheMasterAgain>>) => {
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: m.nodeId, epoch: 3, state: 'frozen' } })
      await NodeState.create({ _id: `move:${m.moveId}`, value: { phase: 'takingOver', at: new Date(), people: [], takeOver: m.lgrai.moves[0].takeOver } } as any)
      forgetAllHomes()
      // Meanwhile the copy was written to: a round that went on from where it stopped would remove it unproven.
      await db().collection('contacts').updateOne({ orgId: m.orgId }, { $set: { companyName: 'Changed while stopped' } })
      return homeDigests(db(), m.orgId)
    }

    it('a stop before the licence resumes at the proof, never at the removal', async () => {
      const m = await onTheMasterAgain()
      const before = await stoppedBeforeTheLicence(m)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in contacts', before)
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'copy_changed' })
    }, 60_000)

    it('a take-over whose view lost it (a cloud of an older release) goes on as one, never as a plain move', async () => {
      const m = await onTheMasterAgain()
      const before = await stoppedBeforeTheLicence(m)
      delete m.lgrai.moves[0].takeOver
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in contacts', before)
    }, 60_000)

    // R1: of a refusal and the licence, exactly one is written. Both leave `takingOver` by a conditional write.
    it('a refusal after another process here wrote the licence puts nothing back and reports nothing', async () => {
      const m = await onTheMasterAgain()
      const T = m.lgrai.moves[0].takeOver
      m.lgrai.onBundle = async () => {
        // The other process, while this one downloads: licensed, and removing the copy, which this one's proof then sees.
        expect(await moveWorker.writeTakeOverLicence(m.moveId, T)).toBe(true)
        await db().collection('contacts').deleteOne({ orgId: m.orgId })
      }
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')).toHaveLength(0)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 3, state: 'frozen' })
      expect(await m.phase()).toMatchObject({ phase: 'removing', takeOver: { moveBackId: m.back, epoch: 2 }, licence: { at: expect.any(Date) } })
    }, 60_000)

    it('a refusal written first: the licence is not written after it, and nothing is removed', async () => {
      const m = await onTheMasterAgain()
      await db().collection('contacts').updateOne({ orgId: m.orgId }, { $set: { companyName: 'Changed after the move back' } })
      const before = await homeDigests(db(), m.orgId)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in contacts', before)
      expect(await moveWorker.writeTakeOverLicence(m.moveId, m.lgrai.moves[0].takeOver)).toBe(false)
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'copy_changed' })
      expect(await m.tick()).toBe(0)
      expect(await homeDigests(db(), m.orgId)).toEqual(before)
      expect(m.reported('/failed')).toHaveLength(1)
    }, 60_000)

    // R1, R6: before the licence the catch, an abort and a retry put the row back and remove nothing; after it, a
    // failure leaves the org empty here, its row lgrai.app's again and never deleted, and the next move a plain one.
    type Again = Awaited<ReturnType<typeof onTheMasterAgain>>
    /** Stopped after the licence in `phase`: the row frozen for this move, part of the old copy gone already. */
    const stoppedAfterTheLicence = async (m: Again, phase: string, removedSome = true) => {
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: m.nodeId, epoch: 3, state: 'frozen' } })
      await NodeState.create({ _id: `move:${m.moveId}`, value: { phase, at: new Date(), people: [], takeOver: m.lgrai.moves[0].takeOver, licence: { at: new Date() } } } as any)
      if (removedSome) await db().collection('contacts').deleteMany({ orgId: m.orgId })
      forgetAllHomes()
    }
    const emptied = async (m: Again) => {
      expect(await orgHasData(db(), m.orgId)).toBeNull()
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
    }
    const NO_COPY = 'holds no copy of the organization now'

    it('before the licence a failure is refused: the row goes back and nothing is removed', async () => {
      const m = await onTheMasterAgain()
      const updateOne = NodeState.updateOne.bind(NodeState)
      const dies = spyOn(NodeState, 'updateOne').mockImplementation(((f: any, u: any, o: any) =>
        u?.$set?.['value.phase'] === 'removing' ? Promise.reject(new Error('the database went away')) : updateOne(f, u, o)) as any)
      try {
        expect(await m.tick()).toBe(1)
      } finally {
        dies.mockRestore()
      }
      await m.refusedKeeping('the database went away', m.kept, undefined, 1)
      expect(m.reported('/failed')[0].body.reason).not.toContain('cannot take')
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'error' })
    }, 60_000)

    it('after the licence a failure leaves the org empty and says so; lgrai.app hears it, and the next move is plain', async () => {
      const m = await onTheMasterAgain()
      // Someone else holds Ana's email here now: lgrai.app's copy cannot come in once the old one is gone.
      await Identity.deleteOne({ _id: m.ana.person._id })
      const someone = await db().collection('identities').insertOne({ email: m.ana.person.email, firstName: 'Someone', lastName: 'Else', tokenVersion: 0, isActive: true, emailVerified: true })
      expect(await m.tick()).toBe(1)
      await emptied(m)
      const reason = m.reported('/failed')[0]?.body.reason
      expect(reason).toContain(NO_COPY)
      expect(reason).not.toContain('nothing was removed')
      expect(await m.phase()).toMatchObject({ phase: 'failed', reason, takeOver: { moveBackId: m.back }, licence: { at: expect.any(Date) } })
      // Until lgrai.app ends the move it hears the same again; nothing is downloaded, proven or put back again.
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed').map(c => c.body.reason)).toEqual([reason, reason])
      expect(m.reported('/bundle')).toHaveLength(1)
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      expect(await m.phase()).toMatchObject({ phase: 'discarded', licence: { at: expect.any(Date) } })
      await emptied(m)

      // lgrai.app offers the next move as a take-over again: with no copy here, it is a plain one.
      await db().collection('identities').deleteOne({ _id: someone.insertedId })
      Object.assign(m.lgrai.moves[0], { id: String(new mongoose.Types.ObjectId()), state: 'copying' })
      expect(await m.tick()).toBe(1)
      const next = ((await NodeState.findById(`move:${m.lgrai.moves[0].id}`).lean()) as any).value
      expect(next.phase).toBe('reported')
      expect(next.takeOver).toBeUndefined()
      expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
    }, 120_000)

    it('#1387: a take-over whose copy carries personal data fails past its licence, and says `personal_data_stays` in its first report and each later one', async () => {
      // A timesheet past lgrai.app's preflight: the old copy here holds it too (imported without the border, as a
      // re-seed would), so both proofs pass; the take-over's import, a move's first into this server, refuses it.
      const m = await onTheMasterAgain(undefined, async s => {
        await db().collection('timesheets').insertOne({ orgId: s.orgId, employeeId: new mongoose.Types.ObjectId(), date: new Date('2026-11-10'), hoursWorked: 8 })
      })
      expect(m.kept.timesheets?.count).toBe(1)
      expect(await m.tick()).toBe(1)
      await emptied(m)
      const [first] = m.reported('/failed')
      expect(first?.body.code).toBe('personal_data_stays')
      expect(first?.body.reason).toContain('the copy carries timesheets')
      expect(first?.body.reason).toContain(NO_COPY)
      expect(await m.phase()).toMatchObject({ phase: 'failed', code: 'personal_data_stays', licence: { at: expect.any(Date) } })
      // Until lgrai.app ends the move it hears the same again, the code with it (`endedPastTheLicence`).
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed').map(c => c.body)).toEqual([first!.body, first!.body])
      expect(m.reported('/copied')).toHaveLength(0)
    }, 120_000)

    /**
     * What a stop of a plain move mid-import leaves, as the move writes it: its phase with no take-over and with the row
     * as it was before the freeze (K3: `rowBefore`, when there was one), then the row frozen for it, some documents in.
     */
    const stoppedMidImport = async (m: Awaited<ReturnType<typeof onTheMaster>>, moveId: string, epoch: number) => {
      const row: any = await OrgHome.findOne({ orgId: m.orgId }).lean()
      const rowBefore = row ? { rowBefore: { epoch: row.epoch, since: row.since } } : {}
      await NodeState.updateOne({ _id: `move:${moveId}` }, { $set: { value: { phase: 'importing', at: new Date(), people: [], ...rowBefore } } }, { upsert: true })
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: m.nodeId, epoch, state: 'frozen', since: new Date() } }, { upsert: true })
      await db().collection('contacts').insertOne({ orgId: m.orgId, companyName: 'Half of an import' })
      forgetAllHomes()
    }
    /** The rounds after such a stop: the same move, plain, to `reported` and then `active`, with lgrai.app's copy whole. */
    const resumesPlain = async (m: Awaited<ReturnType<typeof onTheMaster>>, moveId: string, epoch: number) => {
      const phase = async () => ((await NodeState.findById(`move:${moveId}`).lean()) as any).value
      m.lgrai.calls.length = 0
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')).toHaveLength(0)
      expect((await phase()).phase).toBe('reported')
      expect((await phase()).takeOver).toBeUndefined()
      expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      expect((await phase()).phase).toBe('active')
      forgetAllHomes()
      expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: m.nodeId, epoch, state: 'active' })
    }

    it('the plain move after a failure past the licence, offered as a take-over and stopped mid-import, resumes plain: its record decides', async () => {
      const m = await onTheMasterAgain()
      await Identity.deleteOne({ _id: m.ana.person._id })
      const someone = await db().collection('identities').insertOne({ email: m.ana.person.email, firstName: 'Someone', lastName: 'Else', tokenVersion: 0, isActive: true, emailVerified: true })
      expect(await m.tick()).toBe(1)
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      await emptied(m)
      await db().collection('identities').deleteOne({ _id: someone.insertedId })
      // lgrai.app offers the next move as a take-over again; it ran plain here and stopped mid-import.
      const next = String(new mongoose.Types.ObjectId())
      Object.assign(m.lgrai.moves[0], { id: next, state: 'copying' })
      expect(m.lgrai.moves[0].takeOver).toBeTruthy()
      await stoppedMidImport(m, next, 3)
      await resumesPlain(m, next, 3)
    }, 120_000)

    it('the same stop of a plain first move resumes as before', async () => {
      const m = await onTheMaster()
      await stoppedMidImport(m, m.moveId, m.lgrai.moves[0].epochTo)
      await resumesPlain(m, m.moveId, m.lgrai.moves[0].epochTo)
    }, 60_000)

    /**
     * R2b after R6: a numbering lock of the old tenure is on the row, the take-over failed past its licence, lgrai.app
     * ended it, and the row went back to lgrai.app's with the lock. Someone holds Ana's email here until `clear()`.
     */
    const lockedAndEmptied = async () => {
      const m = await onTheMasterAgain()
      const lock = { since: new Date(Date.now() - 86_400_000), reason: 'restored', detail: 'set in the old tenure' }
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { seriesFrozen: lock } })
      await Identity.deleteOne({ _id: m.ana.person._id })
      const someone = await db().collection('identities').insertOne({ email: m.ana.person.email, firstName: 'Someone', lastName: 'Else', tokenVersion: 0, isActive: true, emailVerified: true })
      expect(await m.tick()).toBe(1)
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      await emptied(m)
      const lockOf = async () => ((await OrgHome.findOne({ orgId: m.orgId }).lean()) as any)?.seriesFrozen
      expect(await lockOf()).toMatchObject(lock)
      /** lgrai.app's next move here, offered as a take-over again: with nothing of the org here it runs plain. */
      const next = () => {
        const id = String(new mongoose.Types.ObjectId())
        Object.assign(m.lgrai.moves[0], { id, state: 'copying' })
        m.lgrai.calls.length = 0
        return id
      }
      const clear = () => db().collection('identities').deleteOne({ _id: someone.insertedId })
      return { m, lock, lockOf, next, clear }
    }

    it('a numbering lock of the old tenure stays on the row when the plain move after R6 fails', async () => {
      const { m, lock, lockOf, next } = await lockedAndEmptied()
      next()
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')[0]?.body.reason).toContain('the email of another person')
      await emptied(m)
      expect(await lockOf()).toMatchObject(lock)
    }, 90_000)

    it('a numbering lock of the old tenure stays on the row when the plain move after R6 is aborted', async () => {
      const { m, lock, lockOf, next, clear } = await lockedAndEmptied()
      await clear()
      const id = next()
      expect(await m.tick()).toBe(1)
      expect(((await NodeState.findById(`move:${id}`).lean()) as any).value.phase).toBe('reported')
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      await emptied(m)
      expect(await lockOf()).toMatchObject(lock)
    }, 90_000)

    it('a numbering lock of the old tenure stays on the row when the plain move after R6 stops mid-import and then fails', async () => {
      const { m, lock, lockOf, next } = await lockedAndEmptied()
      const id = next()
      await stoppedMidImport(m, id, 3)
      // Someone still holds Ana's email here: the import the next round resumes fails.
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')[0]?.body.reason).toContain('the email of another person')
      expect(((await NodeState.findById(`move:${id}`).lean()) as any).value.phase).toBe('failed')
      await emptied(m)
      expect(await lockOf()).toMatchObject(lock)
    }, 90_000)

    it('a plain move after R6 that succeeds carries the lock: legal numbers wait for the product\'s own unlock', async () => {
      const { m, lock, lockOf, next, clear } = await lockedAndEmptied()
      await clear()
      next()
      expect(await m.tick()).toBe(1)
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      forgetAllHomes()
      expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: m.nodeId, epoch: 3, state: 'active' })
      expect(await lockOf()).toMatchObject(lock)
      const orgId = String(m.orgId)
      expect((await captureRejection(getNextNumber(orgId, 'SALES_DOC')))?.code).toBe('series_frozen')
      const series = (await legalSeriesOf(orgId)).map(s => ({ ...s, last: s.prefix === 'SALES_DOC' ? 900 : s.last }))
      await recordLastNumbers(orgId, { id: String(m.ana.user._id) }, series)
      expect(await lockOf()).toBeUndefined()
      expect(await getNextNumber(orgId, 'SALES_DOC')).toBe(`SALES_DOC-${orgYearNow()}-00901`)
    }, 90_000)

    // K9: both ids name the downloads' folder and files here, and the move's address on lgrai.app.
    it('a move whose id carries a path separator is refused before anything: nothing asked, written or removed', async () => {
      const m = await onTheMasterAgain()
      const good = { id: m.lgrai.moves[0].id, orgId: m.lgrai.moves[0].orgId }
      const bad: Array<[string, string]> = [['id', `${'a'.repeat(12)}/../../../${'b'.repeat(6)}`], ['orgId', `..\\${'c'.repeat(22)}`]]
      for (const [field, value] of bad) {
        Object.assign(m.lgrai.moves[0], good, { [field]: value })
        m.lgrai.calls.length = 0
        await m.tick()
        expect({ field, calls: m.lgrai.calls.map(c => c.path) }).toEqual({ field, calls: ['/api/node/v1/moves'] })
        expect(await NodeState.findById(`move:${m.lgrai.moves[0].id}`).lean()).toBeNull()
        forgetAllHomes()
        expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
        expect(await homeDigests(db(), m.orgId)).toEqual(m.kept)
        expect(existsSync(join(orgDir(m.orgId), 'backups'))).toBe(false)
      }
      // A new move with its ids passes: nothing of the refusal stands in its way.
      Object.assign(m.lgrai.moves[0], good)
      expect(await m.tick()).toBe(1)
      expect((await m.phase())?.phase).toBe('reported')
    }, 90_000)

    it('an abort before the licence puts the row back and removes nothing', async () => {
      const m = await onTheMasterAgain()
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: m.nodeId, epoch: 3, state: 'frozen' } })
      await NodeState.create({ _id: `move:${m.moveId}`, value: { phase: 'takingOver', at: new Date(), people: [], takeOver: m.lgrai.moves[0].takeOver } } as any)
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
      expect(await homeDigests(db(), m.orgId)).toEqual(m.kept)
      expect(await m.phase()).toMatchObject({ phase: 'discarded', takeOver: { moveBackId: m.back } })
    }, 60_000)

    it("an abort after the licence leaves the org empty and its row lgrai.app's, never deleted", async () => {
      const m = await onTheMasterAgain()
      await stoppedAfterTheLicence(m, 'removing')
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      await emptied(m)
      expect(await m.phase()).toMatchObject({ phase: 'discarded', reason: expect.stringContaining(NO_COPY), licence: { at: expect.any(Date) } })
    }, 60_000)

    it("a retry after the licence removes what is left of the old copy and takes lgrai.app's", async () => {
      const m = await onTheMasterAgain()
      await stoppedAfterTheLicence(m, 'importing')
      expect(await m.tick()).toBe(1)
      expect(await m.phase()).toMatchObject({ phase: 'reported', takeOver: { moveBackId: m.back }, licence: { at: expect.any(Date) } })
      expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
      expect(m.reported('/bundle')).toHaveLength(1)
    }, 60_000)

    // A stop at each point (the notes' table, with `removing`): tick again, and read what is on disk and the phase.
    // Before the licence a stop resumes at the proofs (above: a copy changed while stopped is refused); in the
    // import, see the retry above; after `imported`, the report is sent again (the first case).
    const noted = (m: Again) => NodeState.create({ _id: `move:${m.moveId}`, value: { phase: 'takingOver', at: new Date(), people: [], takeOver: m.lgrai.moves[0].takeOver } } as any)
    const frozenForThisMove = (m: Again) => OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: m.nodeId, epoch: 3, state: 'frozen' } })
    const stops: Array<[string, (m: Again) => Promise<unknown>]> = [
      ['after the note, before the freeze', m => noted(m)],
      ['after the freeze', async m => (await noted(m), frozenForThisMove(m))],
      ['at the licence, before anything is removed', m => stoppedAfterTheLicence(m, 'removing', false)],
      ['in the removal', m => stoppedAfterTheLicence(m, 'removing')],
    ]
    for (const [where, stop] of stops) {
      it(`a stop ${where}: the next round ends with lgrai.app's copy, and only it`, async () => {
        const m = await onTheMasterAgain()
        await stop(m)
        forgetAllHomes()
        expect(await m.tick()).toBe(1)
        expect(m.reported('/failed')).toHaveLength(0)
        expect(await m.phase()).toMatchObject({ phase: 'reported', takeOver: { moveBackId: m.back }, licence: { at: expect.any(Date) } })
        expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
        forgetAllHomes()
        expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 3, state: 'frozen' })
      }, 60_000)
    }

    /** The next write that gives the row back to lgrai.app does not happen: the process stops there. */
    const stopAtTheRow = () => {
      const updateOne = OrgHome.updateOne.bind(OrgHome)
      return spyOn(OrgHome, 'updateOne').mockImplementation(((f: any, u: any, o: any) =>
        u?.$set?.home === 'global' ? Promise.reject(new Error('stopped here')) : updateOne(f, u, o)) as any)
    }

    it('a stop between a refusal and its row going back: the next round gives the row back and says it once', async () => {
      const m = await onTheMasterAgain()
      await db().collection('contacts').updateOne({ orgId: m.orgId }, { $set: { companyName: 'Changed after the move back' } })
      const before = await homeDigests(db(), m.orgId)
      const stopped = stopAtTheRow()
      try {
        expect(await m.tick()).toBe(0)
      } finally {
        stopped.mockRestore()
      }
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'copy_changed' })
      expect(m.reported('/failed')).toHaveLength(0)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in contacts', before)
      expect(await m.tick()).toBe(0)
      expect(m.reported('/failed')).toHaveLength(1)
    }, 60_000)

    it('a stop between an abort before the licence and its row going back: the next round gives the row back', async () => {
      const m = await onTheMasterAgain()
      await noted(m)
      await frozenForThisMove(m)
      m.lgrai.moves[0].state = 'aborted'
      const stopped = stopAtTheRow()
      try {
        expect(await m.tick()).toBe(0)
      } finally {
        stopped.mockRestore()
      }
      expect(await m.tick()).toBe(1)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
      expect(await homeDigests(db(), m.orgId)).toEqual(m.kept)
      expect(await m.phase()).toMatchObject({ phase: 'discarded', takeOver: { moveBackId: m.back } })
      expect(await m.tick()).toBe(0)
      expect(m.reported('/failed')).toHaveLength(0)
    }, 60_000)

    // R1: the note `takingOver` never replaces a phase that carries the licence.
    it('a note written after another process here wrote the licence changes nothing: nothing removed, nothing said', async () => {
      const m = await onTheMasterAgain()
      const updateOne = NodeState.updateOne.bind(NodeState)
      let late = true
      const writes = spyOn(NodeState, 'updateOne').mockImplementation((async (f: any, u: any, o: any) => {
        // This process read the row as the move back left it; the other one froze it and wrote the licence before its note.
        if (late && u?.$set?.value?.phase === 'takingOver') {
          late = false
          await stoppedAfterTheLicence(m, 'removing', false)
        }
        return updateOne(f, u, o)
      }) as any)
      try {
        expect(await m.tick()).toBe(1)
      } finally {
        writes.mockRestore()
      }
      const at = await m.phase()
      expect(at.phase).toBe('removing')
      expect(at.takeOver).toMatchObject({ moveBackId: m.back, epoch: 2 })
      expect(at.licence?.at).toBeInstanceOf(Date)
      expect(await homeDigests(db(), m.orgId)).toEqual(m.kept)
      expect(m.lgrai.calls.filter(c => c.path !== '/api/node/v1/moves')).toEqual([])
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 3, state: 'frozen' })
    }, 60_000)

    it('with no phase noted yet, the note is written as before', async () => {
      const m = await onTheMasterAgain()
      const updateOne = OrgHome.updateOne.bind(OrgHome)
      // The process stops at the freeze, right after its note.
      const stopped = spyOn(OrgHome, 'updateOne').mockImplementation(((f: any, u: any, o: any) =>
        u?.$set?.state === 'frozen' ? Promise.reject(new Error('stopped here')) : updateOne(f, u, o)) as any)
      try {
        expect(await m.tick()).toBe(0)
      } finally {
        stopped.mockRestore()
      }
      const at = await m.phase()
      expect(at).toMatchObject({ phase: 'takingOver', people: [], takeOver: m.lgrai.moves[0].takeOver })
      expect(at.at).toBeInstanceOf(Date)
      expect(at.licence).toBeUndefined()
      expect(await homeDigests(db(), m.orgId)).toEqual(m.kept)
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
    }, 60_000)

    // R6: only a server that holds nothing of the org takes a take-over as a plain move. Some of it is not nothing.
    it('a server that holds some of the org, with no licence, is refused: nothing removed, nothing imported', async () => {
      const m = await onTheMasterAgain()
      // The org's own row gone, and one document left in another of its collections.
      await discardMoveImport(db(), m.orgId)
      await db().collection('contacts').insertOne({ orgId: m.orgId, companyName: 'Left here' })
      const before = await homeDigests(db(), m.orgId)
      expect(await m.tick()).toBe(1)
      await m.refusedKeeping('changed in', before)
      expect(await m.phase()).toMatchObject({ phase: 'refused', code: 'copy_changed' })
      expect(m.reported('/copied')).toHaveLength(0)
      expect(await db().collection('orgs').countDocuments({ _id: m.orgId })).toBe(0)
    }, 60_000)

    // R2: what the old tenure left beside the documents. (a) The journal, reset as a re-seed resets it.
    it("the old tenure's pages go at the freeze and its went-back record at the arrival: the next one is recorded", async () => {
      const m = await onTheMasterAgain()
      const journal = async () => (await db().collection('repl_orgs').findOne({ orgId: m.orgId })) as any
      await db().collection('repl_orgs').updateOne({ orgId: m.orgId }, { $set: { seq: 7, pages: [{ seq: 7 }], wentBack: { at: new Date(), reason: 'diverged', detail: 'the old tenure' } } }, { upsert: true })
      let pagesAtTheDownload: unknown
      m.lgrai.onBundle = async () => {
        pagesAtTheDownload = (await journal())?.pages
      }
      expect(await m.tick()).toBe(1)
      expect(pagesAtTheDownload).toEqual([])
      expect((await journal())?.wentBack).toBeTruthy()
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      expect((await m.phase())?.phase).toBe('active')
      expect((await journal())?.wentBack).toBeUndefined()
      // The next sign that this database went back is recorded, and locks numbering.
      expect(await noteWentBack(String(m.orgId), 'diverged', 'a history of the new tenure')).toBe(true)
      expect(((await OrgHome.findOne({ orgId: m.orgId }).lean()) as any)?.seriesFrozen?.reason).toBe('went_back')
    }, 90_000)

    // (c) A kept import the old tenure asked for and did not finish: ended at the licence, and never resumed.
    it('a kept import of the old tenure is ended at the licence with its reason, and none resumes after the arrival', async () => {
      const m = await onTheMasterAgain()
      const keptRow = async (id: string) => ((await NodeState.findById(`kept-import:${id}`).lean()) as any)?.value
      const [ours, other] = [String(new mongoose.Types.ObjectId()), String(new mongoose.Types.ObjectId())]
      const by = String(new mongoose.Types.ObjectId())
      await NodeState.create({ _id: `kept-import:${ours}`, value: { orgId: String(m.orgId), state: 'running', requestedBy: by, requestedAt: new Date(), leaseUntil: null, error: 'the last attempt failed' } } as any)
      // Another org's is not this take-over's to end.
      await NodeState.create({ _id: `kept-import:${other}`, value: { orgId: String(new mongoose.Types.ObjectId()), state: 'requested', requestedBy: by, requestedAt: new Date() } } as any)
      let beforeTheLicence: any
      m.lgrai.onBundle = async () => {
        beforeTheLicence = await keptRow(ours)
      }
      expect(await m.tick()).toBe(1)
      expect(beforeTheLicence?.state).toBe('running')
      const ended = await keptRow(ours)
      expect(ended).toMatchObject({ state: 'done', leaseUntil: null })
      expect(ended.doneAt).toBeInstanceOf(Date)
      expect(ended.error).toContain(`the move back ${m.back}`)
      expect((await keptRow(other))?.state).toBe('requested')
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      expect((await m.phase())?.phase).toBe('active')
      await NodeState.deleteOne({ _id: `kept-import:${other}` })
      expect(await keptImportTick()).toBe(0)
      expect(await keptRow(ours)).toEqual(ended)
    }, 90_000)

    // (d) This server's own desktop enrollment keys and codes of the org are credentials into it: they go with the copy.
    it("the server's own enrollment keys and codes of the old tenure go with the copy, and no other org's", async () => {
      const m = await onTheMasterAgain()
      const other = new mongoose.Types.ObjectId()
      const enrollment = (orgId: unknown) => Promise.all([
        db().collection('desktopenrollmentkeys').countDocuments({ orgId }),
        db().collection('desktopenrollmentcodes').countDocuments({ orgId }),
      ])
      for (const orgId of [m.orgId, other]) {
        await db().collection('desktopenrollmentkeys').insertOne({ orgId, name: 'from the old tenure', keyHash: `key-${orgId}`, createdAt: new Date(), revokedAt: null })
        await db().collection('desktopenrollmentcodes').insertOne({ orgId, codeHash: `code-${orgId}`, createdAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), usedAt: null })
      }
      let beforeTheLicence: number[] = []
      m.lgrai.onBundle = async () => {
        beforeTheLicence = await enrollment(m.orgId)
      }
      expect(await m.tick()).toBe(1)
      expect(beforeTheLicence).toEqual([1, 1])
      expect(await enrollment(m.orgId)).toEqual([0, 0])
      expect(await enrollment(other)).toEqual([1, 1])
      expect((await m.phase())?.phase).toBe('reported')
    }, 60_000)

    // (b) A numbering lock of the old tenure is carried: which numbers this site issued last was never answered.
    it('a numbering lock of the old tenure is carried: legal numbers wait until a person records the last ones here', async () => {
      const m = await onTheMasterAgain()
      const orgId = String(m.orgId)
      const lock = { since: new Date(Date.now() - 86_400_000), reason: 'restored', detail: 'set in the old tenure' }
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { seriesFrozen: lock } })
      const frozen = async () => ((await OrgHome.findOne({ orgId: m.orgId }).lean()) as any)?.seriesFrozen
      expect(await m.tick()).toBe(1)
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      expect((await m.phase())?.phase).toBe('active')
      forgetAllHomes()
      expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: m.nodeId, epoch: 3, state: 'active' })
      expect(await frozen()).toMatchObject(lock)
      expect((await captureRejection(getNextNumber(orgId, 'SALES_DOC')))?.code).toBe('series_frozen')
      // The product's own unlock: a person records the last numbers issued here, and numbering resumes above them.
      const series = (await legalSeriesOf(orgId)).map(s => ({ ...s, last: s.prefix === 'SALES_DOC' ? 900 : s.last }))
      await recordLastNumbers(orgId, { id: String(m.ana.user._id) }, series)
      expect(await frozen()).toBeUndefined()
      expect(await getNextNumber(orgId, 'SALES_DOC')).toBe(`SALES_DOC-${orgYearNow()}-00901`)
    }, 90_000)

    // R3: a file the move back left behind is on this server only. A take-over deletes no file from its disk.
    it("deletes no file from the server's disk: a file only this server holds is whole again under its row from lgrai.app", async () => {
      const bytes = Buffer.from('a delivery note that only this server holds')
      let storagePath = ''
      // On lgrai.app its row is in the copy and its bytes are not: the move back took only the files it could get.
      const m = await onTheMasterAgain(async s => {
        storagePath = `${s.orgId}/docs/left-behind.txt`
        await db().collection('files').insertOne({ orgId: s.orgId, uploadedBy: s.ana.user._id, originalName: 'left-behind.txt', storagePath, storageProvider: 'local', mimeType: 'text/plain', size: bytes.length, module: 'documents', createdAt: new Date(), updatedAt: new Date() })
      })
      const file = join(config.upload.dir, storagePath)
      mkdirSync(join(orgDir(m.orgId), 'docs'), { recursive: true })
      writeFileSync(file, bytes)
      expect(await db().collection('files').countDocuments({ orgId: m.orgId, storagePath })).toBe(1)
      expect(await m.tick()).toBe(1)
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      expect((await m.phase())?.phase).toBe('active')
      // Its row came back with lgrai.app's copy, and the same bytes are under the same path.
      expect(await db().collection('files').countDocuments({ orgId: m.orgId, storagePath })).toBe(1)
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file).equals(bytes)).toBe(true)
      // lgrai.app's own files arrived beside it.
      expect(readFileSync(join(orgDir(m.orgId), 'docs', 'receipt.txt'), 'utf8')).toBe('касова бележка 7')
    }, 90_000)

    // K7: at a path both sides have, lgrai.app's bytes replace this server's. Other bytes there are kept first.
    it("keeps this server's file whose bytes differ from lgrai.app's at the same path, whole, in the move's own folder", async () => {
      const cloud = { same: 'a delivery note both sides hold', differ: "the order as lgrai.app holds it", only: 'a contract only lgrai.app holds' }
      const m = await onTheMasterAgain(async s => {
        mkdirSync(join(orgDir(s.orgId), 'docs'), { recursive: true })
        writeFileSync(join(orgDir(s.orgId), 'docs', 'same.txt'), cloud.same)
        writeFileSync(join(orgDir(s.orgId), 'docs', 'differ.txt'), cloud.differ)
        writeFileSync(join(orgDir(s.orgId), 'docs', 'cloud-only.txt'), cloud.only)
      })
      const docs = join(orgDir(m.orgId), 'docs')
      const server = { only: 'a scan only this server holds', differ: 'the order as this server changed it, never sent' }
      mkdirSync(docs, { recursive: true })
      writeFileSync(join(docs, 'server-only.txt'), server.only)
      writeFileSync(join(docs, 'same.txt'), cloud.same)
      writeFileSync(join(docs, 'differ.txt'), server.differ)
      expect(await m.tick()).toBe(1)
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      expect((await m.phase())?.phase).toBe('active')
      // lgrai.app's bytes at every path it has; the file only this server holds is untouched.
      expect(readFileSync(join(docs, 'same.txt'), 'utf8')).toBe(cloud.same)
      expect(readFileSync(join(docs, 'differ.txt'), 'utf8')).toBe(cloud.differ)
      expect(readFileSync(join(docs, 'cloud-only.txt'), 'utf8')).toBe(cloud.only)
      expect(readFileSync(join(docs, 'receipt.txt'), 'utf8')).toBe('касова бележка 7')
      expect(readFileSync(join(docs, 'server-only.txt'), 'utf8')).toBe(server.only)
      // The other bytes are whole in this move's folder, outside the org's upload tree, and nothing else is there.
      const folder = `backups/moves/move-${m.moveId}.kept`
      const kept = join(orgDir(m.orgId), folder, 'docs', 'differ.txt')
      expect(existsSync(kept) && readFileSync(kept, 'utf8')).toBe(server.differ)
      expect(readdirSync(join(orgDir(m.orgId), folder))).toEqual(['docs'])
      expect(readdirSync(join(orgDir(m.orgId), folder, 'docs'))).toEqual(['differ.txt'])
      // Said in the move's record and in the activation's audit entry.
      expect(await m.phase()).toMatchObject({ phase: 'active', keptFiles: { count: 1, folder } })
      const entry: any = await AuditLog.findOne({ orgId: m.orgId, entityType: 'org_move', entityName: `from lgrai.app, replacing the copy of the move back ${m.back}` }).lean()
      expect(entry.changes.find((c: any) => c.field === 'files')).toMatchObject({ oldValue: expect.stringContaining(`1 file with other bytes than lgrai.app's, kept in ${folder}: docs/`), newValue: "lgrai.app's bytes" })
    }, 90_000)

    /** lgrai.app's files for `orgId`: a sidecar of the org's whole tree with each path's bytes. */
    const sidecarOf = (orgId: string, files: Record<string, string>) => {
      const path = join(scratch, `kept-${++n}.files.ndjson.zst`)
      const entry = (p: string, b: string) => JSON.stringify({ path: p, size: Buffer.byteLength(b), sha256: createHash('sha256').update(b).digest('hex'), b64: Buffer.from(b).toString('base64') })
      writeFileSync(path, zlib.zstdCompressSync(Buffer.from([JSON.stringify({ format: FILES_SIDECAR_FORMAT_ORG, orgId }), ...Object.entries(files).map(([p, b]) => entry(p, b))].join('\n') + '\n')))
      return path
    }

    // K7a: a stop in the middle of writing a path leaves its target cut short; what was kept before the write stays.
    it("a kept file is never replaced: the restore after a stop that cut the target short leaves this server's bytes kept", async () => {
      const orgId = String(new mongoose.Types.ObjectId())
      const cloud = "the order as lgrai.app holds it"
      const server = 'the order as this server changed it, never sent'
      const folder = join(orgDir(orgId), 'backups', 'moves', `move-${new mongoose.Types.ObjectId()}.kept`)
      mkdirSync(join(folder, 'docs'), { recursive: true })
      writeFileSync(join(folder, 'docs', 'differ.txt'), server)
      mkdirSync(join(orgDir(orgId), 'docs'), { recursive: true })
      writeFileSync(join(orgDir(orgId), 'docs', 'differ.txt'), cloud.slice(0, 9))
      const res = await restoreFilesSidecar(sidecarOf(orgId, { 'docs/differ.txt': cloud }), orgId, { keepDiffering: folder })
      expect(res).toMatchObject({ written: 1, checksumFailures: [], refused: [] })
      expect(readFileSync(join(folder, 'docs', 'differ.txt')).equals(Buffer.from(server))).toBe(true)
      expect(readFileSync(join(orgDir(orgId), 'docs', 'differ.txt'), 'utf8')).toBe(cloud)
      rmSync(orgDir(orgId), { recursive: true, force: true })
    })

    // K7a: a stop in the middle of a copy leaves it under its temporary name, which is no kept file.
    it("a copy that a stop cut short is no kept file: the next copy of its path keeps this server's bytes whole, counted once", async () => {
      const cloud = "the order as lgrai.app holds it"
      const m = await onTheMasterAgain(async s => {
        mkdirSync(join(orgDir(s.orgId), 'docs'), { recursive: true })
        writeFileSync(join(orgDir(s.orgId), 'docs', 'differ.txt'), cloud)
      })
      const server = 'the order as this server changed it, never sent'
      const docs = join(orgDir(m.orgId), 'docs')
      mkdirSync(docs, { recursive: true })
      writeFileSync(join(docs, 'differ.txt'), server)
      const folder = `backups/moves/move-${m.moveId}.kept`
      mkdirSync(join(orgDir(m.orgId), folder), { recursive: true })
      writeFileSync(join(orgDir(m.orgId), folder, KEEPING_FILE), server.slice(0, 12))
      expect(await m.tick()).toBe(1)
      expect(readFileSync(join(docs, 'differ.txt'), 'utf8')).toBe(cloud)
      expect(readFileSync(join(orgDir(m.orgId), folder, 'docs', 'differ.txt'), 'utf8')).toBe(server)
      expect(readdirSync(join(orgDir(m.orgId), folder))).toEqual(['docs'])
      expect(await m.phase()).toMatchObject({ phase: 'reported', keptFiles: { count: 1, folder } })
    }, 90_000)

    // K7b: every move to this server keeps, also the plain one after a take-over that failed past its licence.
    it("the plain move after a take-over failed past its licence keeps the old copy's file whose bytes differ, in its own folder", async () => {
      const cloud = "the order as lgrai.app holds it"
      const m = await onTheMasterAgain(async s => {
        mkdirSync(join(orgDir(s.orgId), 'docs'), { recursive: true })
        writeFileSync(join(orgDir(s.orgId), 'docs', 'differ.txt'), cloud)
      })
      const server = 'the order as this server changed it, never sent'
      const docs = join(orgDir(m.orgId), 'docs')
      mkdirSync(docs, { recursive: true })
      writeFileSync(join(docs, 'differ.txt'), server)
      // Someone else holds Ana's email here: the take-over fails in its import, before a file is restored.
      await Identity.deleteOne({ _id: m.ana.person._id })
      const someone = await db().collection('identities').insertOne({ email: m.ana.person.email, firstName: 'Someone', lastName: 'Else', tokenVersion: 0, isActive: true, emailVerified: true })
      expect(await m.tick()).toBe(1)
      expect(await m.phase()).toMatchObject({ phase: 'failed', takeOver: { moveBackId: m.back } })
      expect(readFileSync(join(docs, 'differ.txt'), 'utf8')).toBe(server)
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      await db().collection('identities').deleteOne({ _id: someone.insertedId })
      // lgrai.app's next move, offered as a take-over again, runs plain here.
      const next = String(new mongoose.Types.ObjectId())
      Object.assign(m.lgrai.moves[0], { id: next, state: 'copying' })
      expect(await m.tick()).toBe(1)
      const folder = `backups/moves/move-${next}.kept`
      const kept = join(orgDir(m.orgId), folder, 'docs', 'differ.txt')
      expect(existsSync(kept) && readFileSync(kept, 'utf8')).toBe(server)
      expect(readFileSync(join(docs, 'differ.txt'), 'utf8')).toBe(cloud)
      m.lgrai.moves[0].state = 'done'
      expect(await m.tick()).toBe(1)
      const record = ((await NodeState.findById(`move:${next}`).lean()) as any).value
      expect(record).toMatchObject({ phase: 'active', keptFiles: { count: 1, folder } })
      expect(record.takeOver).toBeUndefined()
      const entry: any = await AuditLog.findOne({ orgId: m.orgId, entityType: 'org_move', entityName: 'from lgrai.app' }).lean()
      expect(entry.changes.find((c: any) => c.field === 'files')).toMatchObject({ oldValue: expect.stringContaining(`1 file with other bytes than lgrai.app's, kept in ${folder}: docs/`), newValue: "lgrai.app's bytes" })
    }, 120_000)

    // K7c: a move whose import fails after it kept files says what it kept, and nothing is removed from its folder.
    it('a take-over whose import fails after it kept a file says so in its failed record, and the file stays', async () => {
      const cloud = "the order as lgrai.app holds it"
      const m = await onTheMasterAgain(async s => {
        mkdirSync(join(orgDir(s.orgId), 'docs'), { recursive: true })
        writeFileSync(join(orgDir(s.orgId), 'docs', 'differ.txt'), cloud)
      })
      const server = 'the order as this server changed it, never sent'
      mkdirSync(join(orgDir(m.orgId), 'docs'), { recursive: true })
      writeFileSync(join(orgDir(m.orgId), 'docs', 'differ.txt'), server)
      // One of lgrai.app's files arrives with another checksum than recorded: the import fails once every file is written.
      const lines = zlib.zstdDecompressSync(readFileSync(m.served.files)).toString('utf8').split('\n')
      const damaged = zlib.zstdCompressSync(Buffer.from(lines.map(l => (l.includes('"docs/receipt.txt"') ? JSON.stringify({ ...JSON.parse(l), sha256: '0'.repeat(64) }) : l)).join('\n')))
      writeFileSync(m.served.files, damaged)
      m.lgrai.moves[0].files = { ...m.lgrai.moves[0].files, sha256: createHash('sha256').update(damaged).digest('hex'), bytes: damaged.length }
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')[0]?.body.reason).toContain('1 files arrived damaged')
      const folder = `backups/moves/move-${m.moveId}.kept`
      const kept = join(orgDir(m.orgId), folder, 'docs', 'differ.txt')
      expect(await m.phase()).toMatchObject({ phase: 'failed', keptFiles: { count: 1, folder } })
      expect(existsSync(kept) && readFileSync(kept, 'utf8')).toBe(server)
      // Nor does the abort remove it.
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      expect(await m.phase()).toMatchObject({ phase: 'discarded', keptFiles: { count: 1, folder } })
      expect(readFileSync(kept, 'utf8')).toBe(server)
    }, 90_000)

    // L1: whatever phase ends a move to this server says how many files it kept and where, read from its folder when
    // no earlier record says it, on the plain path and the take-over's.
    const receiptHere = 'the receipt as this server changed it, never sent'
    /** A first move, plain, to a server whose disk holds other bytes at a path of lgrai.app's copy. */
    const plainKeeping = () =>
      onTheMaster(async s => {
        mkdirSync(join(orgDir(s.orgId), 'docs'), { recursive: true })
        writeFileSync(join(orgDir(s.orgId), 'docs', 'receipt.txt'), receiptHere)
      })
    /** The copy's files arrive with one checksum other than recorded: the import fails once every file is written. */
    const damageFiles = (m: Awaited<ReturnType<typeof onTheMaster>>) => {
      const lines = zlib.zstdDecompressSync(readFileSync(m.served.files)).toString('utf8').split('\n')
      const damaged = zlib.zstdCompressSync(Buffer.from(lines.map(l => (l.includes('"docs/receipt.txt"') ? JSON.stringify({ ...JSON.parse(l), sha256: '0'.repeat(64) }) : l)).join('\n')))
      writeFileSync(m.served.files, damaged)
      m.lgrai.moves[0].files = { ...m.lgrai.moves[0].files, sha256: createHash('sha256').update(damaged).digest('hex'), bytes: damaged.length }
    }
    /** What a stop in the middle of the file restore leaves of a move's record: its phase before `imported`, naming no kept file. */
    const stopMidRestore = (moveId: string) =>
      NodeState.updateOne({ _id: `move:${moveId}` }, { $set: { 'value.phase': 'importing' }, $unset: { 'value.keptFiles': 1, 'value.copy': 1 } })
    const recordOf = async (moveId: string) => ((await NodeState.findById(`move:${moveId}`).lean()) as any)?.value

    it('a plain move whose import fails after it kept a file says so in its failed record, and its abort says it too', async () => {
      const m = await plainKeeping()
      damageFiles(m)
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')[0]?.body.reason).toContain('1 files arrived damaged')
      const folder = `backups/moves/move-${m.moveId}.kept`
      const kept = join(orgDir(m.orgId), folder, 'docs', 'receipt.txt')
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'failed', keptFiles: { count: 1, folder } })
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'discarded', keptFiles: { count: 1, folder } })
      expect(readFileSync(kept, 'utf8')).toBe(receiptHere)
    }, 90_000)

    it('a plain move that failed after it kept a file, retried and refused here, says what it kept in its refusal', async () => {
      const m = await plainKeeping()
      damageFiles(m)
      expect(await m.tick()).toBe(1)
      const folder = `backups/moves/move-${m.moveId}.kept`
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'failed', keptFiles: { count: 1, folder } })
      // lgrai.app did not end the move, and something of the org is here now: the next round refuses it.
      await db().collection('contacts').insertOne({ orgId: m.orgId, companyName: 'Written here meanwhile' })
      m.lgrai.calls.length = 0
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed')[0]?.body.reason).toContain('already holds data of the org')
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'refused', keptFiles: { count: 1, folder } })
    }, 90_000)

    it('a plain move stopped in the middle of its file restore and then aborted says what it kept, read from its folder', async () => {
      const m = await plainKeeping()
      expect(await m.tick()).toBe(1)
      const folder = `backups/moves/move-${m.moveId}.kept`
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'reported', keptFiles: { count: 1, folder } })
      await stopMidRestore(m.moveId)
      expect((await recordOf(m.moveId)).keptFiles).toBeUndefined()
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'discarded', keptFiles: { count: 1, folder } })
      expect(readFileSync(join(orgDir(m.orgId), folder, 'docs', 'receipt.txt'), 'utf8')).toBe(receiptHere)
      expect(await OrgHome.exists({ orgId: m.orgId })).toBeNull()
    }, 90_000)

    it('a take-over stopped in the middle of its file restore and then aborted says what it kept, read from its folder', async () => {
      const cloud = "the order as lgrai.app holds it"
      const m = await onTheMasterAgain(async s => {
        mkdirSync(join(orgDir(s.orgId), 'docs'), { recursive: true })
        writeFileSync(join(orgDir(s.orgId), 'docs', 'differ.txt'), cloud)
      })
      const server = 'the order as this server changed it, never sent'
      mkdirSync(join(orgDir(m.orgId), 'docs'), { recursive: true })
      writeFileSync(join(orgDir(m.orgId), 'docs', 'differ.txt'), server)
      expect(await m.tick()).toBe(1)
      const folder = `backups/moves/move-${m.moveId}.kept`
      expect(await m.phase()).toMatchObject({ phase: 'reported', keptFiles: { count: 1, folder } })
      await stopMidRestore(m.moveId)
      expect(await m.phase()).toMatchObject({ phase: 'importing', takeOver: { moveBackId: m.back }, licence: { at: expect.any(Date) } })
      expect((await m.phase()).keptFiles).toBeUndefined()
      m.lgrai.moves[0].state = 'aborted'
      expect(await m.tick()).toBe(1)
      expect(await m.phase()).toMatchObject({ phase: 'discarded', licence: { at: expect.any(Date) }, keptFiles: { count: 1, folder } })
      expect(readFileSync(join(orgDir(m.orgId), folder, 'docs', 'differ.txt'), 'utf8')).toBe(server)
      await emptied(m)
    }, 90_000)

    // L7: what a plain move imported and could not remove is not forgotten. The move stays where it is (its row frozen
    // for it, its phase, nothing said as ended), and the next round takes the step up again.
    /** The removal of what a move imported fails, once: at the credentials it delivered, after its documents went. */
    const removalFailsOnce = () => {
      const deleteMany = LocalCredential.deleteMany.bind(LocalCredential)
      let failed = false
      return spyOn(LocalCredential, 'deleteMany').mockImplementation(((f: any, ...rest: any[]) => {
        if (failed || f?.source !== 'lgrai') return (deleteMany as any)(f, ...rest)
        failed = true
        return Promise.reject(new Error('the database went away'))
      }) as any)
    }
    /** A plain move whose import fails on a damaged file, and whose half import cannot be removed then. */
    const failedNotRemoved = async () => {
      const m = await onTheMaster()
      const whole = { bytes: readFileSync(m.served.files), files: { ...m.lgrai.moves[0].files } }
      damageFiles(m)
      const failing = removalFailsOnce()
      try {
        expect(await m.tick()).toBe(1)
      } finally {
        failing.mockRestore()
      }
      await stillThere(m)
      return { m, whole }
    }
    const stillThere = async (m: Awaited<ReturnType<typeof onTheMaster>>) => {
      forgetAllHomes()
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 1, state: 'frozen' })
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'importing', waiting: { on: 'removal', detail: expect.stringContaining('the database went away') } })
      expect(await LocalCredential.countDocuments({ forOrgId: m.orgId })).toBeGreaterThan(0)
      expect(m.reported('/failed')).toHaveLength(0)
    }
    const nothingOfTheOrg = async (m: Awaited<ReturnType<typeof onTheMaster>>) => {
      expect(await orgHasData(db(), m.orgId)).toBeNull()
      expect(await Identity.exists({ _id: m.ana.person._id })).toBeNull()
      expect(await LocalCredential.countDocuments({ forOrgId: m.orgId })).toBe(0)
      expect(await OrgHome.exists({ orgId: m.orgId })).toBeNull()
    }

    it('a plain move whose half import cannot be removed after a failure stays where it is; the next round removes it and ends the move', async () => {
      const { m, whole } = await failedNotRemoved()
      // The next round: the half import goes, the damaged copy fails again, and the move ends as a failure does.
      expect(await m.tick()).toBe(1)
      expect(m.reported('/failed').map(c => c.body.reason)).toEqual([expect.stringContaining('1 files arrived damaged')])
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'failed' })
      await nothingOfTheOrg(m)
      // A new move of the org to this server, with the copy whole, is taken.
      writeFileSync(m.served.files, whole.bytes)
      const next = String(new mongoose.Types.ObjectId())
      m.lgrai.moves = [{ ...m.lgrai.moves[0], id: next, files: whole.files }]
      expect(await m.tick()).toBe(1)
      expect(await recordOf(next)).toMatchObject({ phase: 'reported' })
      expect(await collectionDigests(db(), m.orgId)).toEqual(m.digests)
    }, 120_000)

    it('an abort is not taken while what the move imported is still here: a removal that fails again waits, the next one discards', async () => {
      const { m } = await failedNotRemoved()
      m.lgrai.moves[0].state = 'aborted'
      const failing = removalFailsOnce()
      try {
        expect(await m.tick()).toBe(1)
      } finally {
        failing.mockRestore()
      }
      await stillThere(m)
      expect(await m.tick()).toBe(1)
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'discarded' })
      await nothingOfTheOrg(m)
      expect(await m.tick()).toBe(0)
    }, 120_000)

    // L8: one move whose step throws ends that move's round only. It is said once, with its id and what failed.
    it('a plain move whose step throws is said with its id, and the move listed after it is taken in the same round', async () => {
      const m = await onTheMaster()
      // Listed first: another org's plain move, whose step fails at its first read of that org's home row here.
      const other = { id: String(new mongoose.Types.ObjectId()), orgId: String(new mongoose.Types.ObjectId()) }
      m.lgrai.moves.unshift({ ...m.lgrai.moves[0], ...other })
      const findOne = OrgHome.findOne.bind(OrgHome)
      const reads = spyOn(OrgHome, 'findOne').mockImplementation(((f: any, ...rest: any[]) => {
        if (String(f?.orgId) === other.orgId) throw new Error('the database did not answer')
        return (findOne as any)(f, ...rest)
      }) as any)
      const warn = spyOn(logger, 'warn')
      try {
        expect(await m.tick()).toBe(1)
        expect(warn.mock.calls.filter(([o]: any[]) => o?.moveId === other.id)).toEqual([[expect.objectContaining({ err: 'the database did not answer' }), expect.any(String)]])
        expect(warn.mock.calls.some(([, words]: any[]) => String(words).includes('could not be asked'))).toBe(false)
      } finally {
        reads.mockRestore()
        warn.mockRestore()
      }
      // The move listed after it was taken in that round; the one that failed wrote nothing and is tried again.
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'reported' })
      expect(m.reported('/copied')).toHaveLength(1)
      expect(await recordOf(other.id)).toBeUndefined()
    }, 90_000)

    // L9: everything the round does for one move is in one catch, the read of its phase too.
    it('a move that throws where its phase is read is said with its id, and the move listed after it is taken in the same round', async () => {
      const m = await onTheMaster()
      const other = { id: String(new mongoose.Types.ObjectId()), orgId: String(new mongoose.Types.ObjectId()) }
      m.lgrai.moves.unshift({ ...m.lgrai.moves[0], ...other })
      const findById = NodeState.findById.bind(NodeState)
      const reads = spyOn(NodeState, 'findById').mockImplementation(((id: any, ...rest: any[]) => {
        if (id === `move:${other.id}`) throw new Error('the database did not answer')
        return (findById as any)(id, ...rest)
      }) as any)
      const warn = spyOn(logger, 'warn')
      try {
        expect(await m.tick()).toBe(1)
        expect(warn.mock.calls.filter(([o]: any[]) => o?.moveId === other.id)).toEqual([[expect.objectContaining({ err: 'the database did not answer' }), expect.any(String)]])
        expect(warn.mock.calls.some(([, words]: any[]) => /could not be asked|stopped early/.test(String(words)))).toBe(false)
      } finally {
        reads.mockRestore()
        warn.mockRestore()
      }
      expect(await recordOf(m.moveId)).toMatchObject({ phase: 'reported' })
      expect(m.reported('/copied')).toHaveLength(1)
      expect(await recordOf(other.id)).toBeUndefined()
    }, 90_000)
  })
})

describe('the routes (FR-20.79)', () => {
  const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
  // FR-27 P3-2: the role decides, so the shop's people get theirs (0015, exactly their access) and sign in as sign-in
  // issues their session.
  const userToken = async (u: any, orgId: string) => {
    await rolesFromSets.up({ db: mongoose.connection.db as any, log: () => {}, orgFilter: { orgId: new mongoose.Types.ObjectId(orgId) } })
    return signer.sign({ ...(await tokenize((await User.findById(u._id).exec())!)), orgId })
  }
  const call = (path: string, init: RequestInit = {}) => app.handle(new Request(`http://localhost${path}`, init))
  const post = (body: unknown, token?: string): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })

  it("an org admin's on lgrai.app only; a server sees only its own moves, and its copy only while it is wanted", async () => {
    const s = await shop()
    const admin = await userToken(s.ana.user, String(s.orgId))
    const memberToken = await userToken(s.boris.user, String(s.orgId))
    const base = `/api/org/${s.orgId}/moves`

    expect((await call(`${base}/preflight`, post({ nodeId: s.nodeId }, memberToken))).status).toBe(403)
    const pre = await call(`${base}/preflight`, post({ nodeId: s.nodeId, allowMissing: s.allow }, admin))
    expect(pre.status).toBe(200)
    expect((await pre.json()).ok).toBe(true)
    expect((await call(`${base}/preflight`, post({ nodeId: 'not-a-node' }, admin))).status).toBe(422)

    const started = await call(`${base}/`, post({ nodeId: s.nodeId, allowMissing: s.allow }, admin))
    expect(started.status).toBe(200)
    const { move } = await started.json()
    expect(move).toMatchObject({ state: 'freezing', to: s.nodeId })
    expect(JSON.stringify(move)).not.toContain('ndjson')
    expect((await (await call(`${base}/current`, { headers: { authorization: `Bearer ${admin}` } })).json()).move.id).toBe(move.id)
    // B31 (R11): the page reads the issued sales a move back's digest wait named; a move without them says null.
    expect(move.salesOnlyHere).toBeNull()
    await OrgMove.updateOne({ _id: move.id }, { $set: { salesOnlyHere: { askedAt: new Date(), of: ['invoices'], at: new Date(), count: 51, numbers: ['INV-2026-00099'] } } })
    expect((await (await call(`${base}/current`, { headers: { authorization: `Bearer ${admin}` } })).json()).move.salesOnlyHere).toEqual({ count: 51, numbers: ['INV-2026-00099'], over: null })
    await OrgMove.updateOne({ _id: move.id }, { $unset: { salesOnlyHere: '' } })

    // The server's own routes: its moves, and the copy only once it is built.
    const node = { authorization: `Bearer ${s.token}` }
    expect((await (await call('/api/node/v1/moves', { headers: node })).json()).moves).toHaveLength(1)
    expect((await call(`/api/node/v1/moves/${move.id}/bundle`, { headers: node })).status).toBe(404)
    await moveTick(new Date(Date.now() + 2 * HOME_CACHE_MS + 1_000))
    const bundle = await call(`/api/node/v1/moves/${move.id}/bundle`, { headers: node })
    expect(bundle.status).toBe(200)
    expect((await bundle.arrayBuffer()).byteLength).toBeGreaterThan(0)
    expect((await call(`/api/node/v1/moves/${move.id}/bundle`)).status).toBe(401)
    const bad = await call(`/api/node/v1/moves/${move.id}/copied`, post({ digests: {}, people: 0, credentials: 0 }))
    expect(bad.status).toBe(401)

    // The abort works while the org is frozen: the home gate lets global's own record through.
    const aborted = await call(`${base}/${move.id}/abort`, post({}, admin))
    expect(aborted.status).toBe(200)
    expect((await aborted.json()).move.state).toBe('aborted')

    ;(config.node as any).role = 'master'
    expect((await call(`${base}/preflight`, post({ nodeId: s.nodeId }, admin))).status).toBe(404)
  }, 60_000)
})
