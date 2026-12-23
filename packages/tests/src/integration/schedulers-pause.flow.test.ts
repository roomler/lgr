/**
 * #1283 (FR-20 B52): what a handover's pause of the schedulers does to the jobs that call another server, and on two
 * real APIs. A job whose call is cut must come again: a night's backup must not be done with no copy off the server, a
 * mail must not wait an hour, a person's request must not be refused, a move must not fail. `unit/schedulers-pause.test.ts`
 * holds the pause itself.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, BackupRun, NodeState, Org, OrgHome, Outbox } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { workInFlight } from 'services/background/work-in-flight'
import { createAuditEntry, recordAuditEntries } from 'services/biz/audit-log.service'
import { generateBackupKeyPair } from 'services/biz/backup/backup-crypto'
import { backupTick } from 'services/biz/backup/backup-runner.service'
import { forgetJoinRound, memberJoinsTick } from 'services/biz/identity/member-join-take.service'
import { moveWorkerTick } from 'services/biz/move/move-worker.service'
import { oldCopyTick } from 'services/biz/move/old-copy-removal.service'
import { outboxTick } from 'services/biz/relay/outbox-worker'
import { asRun, type ScheduledRun } from 'services/scheduler/run-signal'
import { newSchedulerHealth, pauseSchedulers, resumeSchedulers, runTick, runningTicks, stopSchedulers } from 'services/scheduler/registry'
import { clearCollections, setupTestDB, teardownTestDB, testDbUri } from '../setup'
import { createTestContact, createTestOrg } from '../helpers/factories'
import { startNode } from '../two-node/harness'

setDefaultTimeout(60_000)

const NODE_ID = 'master-schedulerspause01'
const saved = {
  role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile, uploads: config.upload.dir,
  s3: { ...config.backup.s3 }, key: config.backup.encryptionPublicKey, fetch: globalThis.fetch,
}
let tmp: string
beforeAll(async () => {
  await setupTestDB()
  tmp = mkdtempSync(join(tmpdir(), 'lgr-spf-'))
  config.upload.dir = tmp
})
afterAll(async () => {
  config.upload.dir = saved.uploads
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  await teardownTestDB()
})
afterEach(async () => {
  globalThis.fetch = saved.fetch
  stopSchedulers()
  Object.assign(config.node, { role: saved.role, id: saved.id })
  Object.assign(config.outbox, { tokenFile: saved.tokenFile })
  Object.assign(config.backup.s3, saved.s3)
  config.backup.encryptionPublicKey = saved.key
  forgetAllHomes()
  await clearCollections()
})

async function until(what: string, cond: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 600; i++) { if (await cond()) return; await Bun.sleep(50) }
  throw new Error(`never: ${what}`)
}

/** This process as a linked master, its token current. */
function linkedMaster(): void {
  Object.assign(config.node, { role: 'master', id: NODE_ID })
  const tokenFile = join(tmp, 'node-token.json')
  writeFileSync(tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
  Object.assign(config.outbox, { tokenFile })
  forgetAllHomes()
}

/** A run whose calls a pause ends while the first of them waits for its answer; `asked` is every call it made. */
function pausedAtFirstCall() {
  const stop = new AbortController()
  const run: ScheduledRun = { signal: stop.signal, cut: false }
  const asked: string[] = []
  const waits = ((url: string | URL, init: RequestInit) => {
    asked.push(new URL(String(url)).pathname)
    setTimeout(() => stop.abort(new Error('paused')), 20)
    return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
  }) as unknown as typeof fetch
  return { run, stop, asked, waits }
}

describe('a call cut for a handover is not written down as a failure', () => {
  it('a night\'s backup whose upload is cut comes again, whole, and none of its attempts is used', async () => {
    const org = await createTestOrg()
    await createTestContact(org._id as any, { companyName: 'Kept Ltd' })
    const second = await createTestOrg()
    await Org.updateMany({ _id: { $in: [org._id, second._id] } }, { $set: { 'settings.timezone': 'UTC', 'settings.backup': { enabled: true, hour: 0 } } }).exec()
    let answers = false
    const puts: string[] = []
    const store = Bun.serve({
      hostname: '127.0.0.1', port: 0, maxRequestBodySize: 64 * 1024 * 1024, idleTimeout: 0,
      fetch: async r => {
        if (r.method === 'PUT') puts.push(new URL(r.url).pathname)
        if (!answers) await new Promise(() => {})
        await r.arrayBuffer()
        return new Response('', { headers: { etag: '"e"' } })
      },
    })
    try {
      Object.assign(config.backup.s3, {
        endpoint: `http://127.0.0.1:${store.port}`, region: 'x', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's', forcePathStyle: true,
        prefix: 'lgr', scope: 'all', keep: 0, objectLockMode: '',
      })
      config.backup.encryptionPublicKey = generateBackupKeyPair().publicKey
      const def = { name: 'backup', where: 'every-pod' as const, intervalMs: 600_000, tick: (due: Date) => backupTick(due) }
      const h = newSchedulerHealth(def)
      const run = runTick(def, h, new Date())
      await until('the upload waits', () => puts.length === 1)
      pauseSchedulers()
      await run
      const cut: any[] = await BackupRun.find({}).lean()
      // The second organisation's was not begun.
      expect(cut.map(r => ({ status: r.status, attempts: r.attempts, done: r.completedAt ?? null }))).toEqual([{ status: 'failed', attempts: 0, done: null }])
      answers = true
      resumeSchedulers()
      await until('it was made again', () => runningTicks().length === 0)
      const rows: any[] = await BackupRun.find({}).lean()
      expect(rows.map(r => ({ status: r.status, attempts: r.attempts, off: r.destinations.map((d: any) => `${d.name} ${d.status}`).filter((d: string) => d.startsWith('s3')) })))
        .toEqual([{ status: 'completed', attempts: 1, off: ['s3 reached'] }, { status: 'completed', attempts: 1, off: ['s3 reached'] }])
      expect(h).toMatchObject({ runs: 2, failures: 1, cutShort: 1 })
    } finally {
      store.stop(true)
    }
  })

  it('a mail is due again at once, and the mails after it were not touched', async () => {
    const org = await createTestOrg()
    linkedMaster()
    const now = new Date()
    const mail = (id: string, at: number) => ({ _id: id, orgId: org._id, kind: 'mail', state: 'queued', attempts: 5, nextAt: new Date(now.getTime() + at), payload: { to: 'a@b.test', subject: 's', html: 'h' }, createdAt: now, updatedAt: now })
    await Outbox.collection.insertMany([mail('m1', -2000), mail('m2', -1000)] as any)
    const { run, asked, waits } = pausedAtFirstCall()
    globalThis.fetch = waits
    await asRun(run, () => outboxTick())
    globalThis.fetch = saved.fetch
    const rows: any[] = await Outbox.find({}).sort({ _id: 1 }).lean()
    expect(asked).toEqual(['/api/node/v1/relay/mail'])
    expect(rows.map(r => ({ id: r._id, state: r.state, attempts: r.attempts, due: r.nextAt.getTime() <= Date.now() })))
      .toEqual([{ id: 'm1', state: 'queued', attempts: 6, due: true }, { id: 'm2', state: 'queued', attempts: 5, due: true }])
    expect(run.cut).toBe(true)
  })

  it('a person\'s request to remove an old copy stays asked for, not refused', async () => {
    const org = await createTestOrg()
    linkedMaster()
    await OrgHome.create({ orgId: org._id, home: 'global', epoch: 3, state: 'active' } as any)
    const name = ((await Org.findById(org._id).lean()) as any).name
    const _id = `old-copy:${org._id}`
    await NodeState.create({ _id, value: { phase: 'requested', orgId: String(org._id), typedName: name, requestId: new mongoose.Types.ObjectId().toHexString() } } as any)
    const { run, asked, waits } = pausedAtFirstCall()
    expect(await asRun(run, () => oldCopyTick(new Date(), waits))).toBe(0)
    expect({ asked: asked.length, phase: ((await NodeState.findById(_id).lean()) as any).value.phase }).toEqual({ asked: 1, phase: 'requested' })
    // The same with no pause is a refusal, as it was.
    await oldCopyTick(new Date(), (async () => { throw new Error('no line') }) as unknown as typeof fetch)
    expect(((await NodeState.findById(_id).lean()) as any).value.phase).toBe('refused')
  })

  it('the round of the joins does not back off', async () => {
    linkedMaster()
    forgetJoinRound()
    const { run, waits } = pausedAtFirstCall()
    expect(await asRun(run, () => memberJoinsTick(new Date(), waits))).toBe('unreachable')
    let again = 0
    await memberJoinsTick(new Date(), (async () => { again++; return Response.json({ items: [] }) }) as unknown as typeof fetch)
    expect(again).toBe(1)
    forgetJoinRound()
  })

  it('a move\'s own call goes to its end, and no further move begins', async () => {
    linkedMaster()
    const stop = new AbortController()
    const run: ScheduledRun = { signal: stop.signal, cut: false }
    const id = () => new mongoose.Types.ObjectId().toHexString()
    const moves = [1, 2].map(() => ({ id: id(), orgId: id(), kind: 'to_master', state: 'copying', epochTo: 2, bundle: { sha256: 'x', bytes: 1 }, files: { sha256: 'x', bytes: 1 } }))
    await OrgHome.create(moves.map(m => ({ orgId: m.orgId, home: NODE_ID, epoch: 1, state: 'active' })) as any)
    forgetAllHomes()
    const said: string[] = []
    const cloud = (async (url: string | URL, init: RequestInit) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/node/v1/moves') return Response.json({ moves })
      stop.abort(new Error('paused'))
      await Bun.sleep(30)
      said.push(`${path.split('/').slice(-2).join('/')} ${init.signal!.aborted ? 'cut' : 'whole'}`)
      return Response.json({})
    }) as unknown as typeof fetch
    await asRun(run, () => moveWorkerTick(new Date(), cloud))
    expect(said).toEqual([`${moves[0]!.id}/failed whole`])
    expect(run.cut).toBe(true)
  })
})

it('an audit entry nobody waits for is work until it is written, one or a price run\'s thousands', async () => {
  const org = await createTestOrg()
  const entry = { orgId: String(org._id), userId: new mongoose.Types.ObjectId().toHexString(), action: 'update', module: 'warehouse', entityType: 'product', entityId: new mongoose.Types.ObjectId().toHexString() }
  const real = { create: AuditLog.create, insertMany: AuditLog.insertMany }
  let go!: () => void
  const held = () => new Promise<void>(r => { go = r })
  try {
    ;(AuditLog as any).create = held
    ;(AuditLog as any).insertMany = held
    for (const [name, write] of [['entry', () => createAuditEntry(entry)], ['entries', () => { void recordAuditEntries([entry, entry]) }]] as const) {
      write()
      // At once, before the request that wrote it can answer.
      expect(workInFlight().map(w => `${w.kind} ${w.name}`)).toEqual([`audit ${name}`])
      await until('the write is held', () => !!go)
      go()
      await until('it is written', () => workInFlight().length === 0)
    }
  } finally {
    Object.assign(AuditLog, real)
  }
})

describe('on real APIs', () => {
  const SECRET = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const api = async (role: 'master' | 'global', name: string) => {
    const socket = join(tmp, `${name}.sock`)
    const node = await startNode(role, join(tmp, name), {
      mongoUri: testDbUri().replace(/\/([^/?]+)(\?|$)/, `/$1-${role}$2`),
      env: { LGR_FRONT_SECRET: SECRET, LGR_CONTROL_SOCKET: socket, ...(role === 'master' ? { LGR_NODE_ID: NODE_ID } : {}) },
      probeHeaders: { 'x-lgr-front': SECRET, 'x-lgr-source': 'console' },
    })
    const ask = (path: string, method = 'POST') => fetch(`http://lgr-api${path}`, { method, unix: socket, headers: { 'x-lgr-front': SECRET } } as any)
    const jobs = async () => ((await (await ask('/status', 'GET')).json()) as any).schedulers as any[]
    const sum = async (what: 'runs' | 'putOff') => (await jobs()).reduce((n, j) => n + (j[what] ?? 0), 0)
    const idle = async () => ((await (await ask('/work', 'GET')).json()) as any)
    return { node, ask, sum, jobs, idle }
  }

  it('a master begins no run while asked, all of them again when nobody asks any more; global has no such ask', async () => {
    const [m, a, b] = await Promise.all([api('master', 'm'), api('global', 'a'), api('global', 'b')])
    try {
      await until('its first runs were made', async () => (await m.sum('runs')) > 5 && (await a.sum('runs')) > 3)
      const pods = [a, b]
      const podRuns = await Promise.all(pods.map(p => p.sum('runs')))
      for (const p of pods) expect([(await p.ask('/drain')).status, (await p.ask('/drain/end')).status]).toEqual([404, 404])

      expect(await (await m.ask('/drain')).json()).toEqual({ paused: true, leaseMs: 15_000 })
      await until('nothing runs', async () => (await m.idle()).idle)
      const before = await m.sum('runs')
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(2_000)
        await m.ask('/drain')
      }
      expect({ runs: await m.sum('runs'), paused: (await m.idle()).paused }).toEqual({ runs: before, paused: true })
      const putOff = (await m.jobs()).filter(j => j.putOff > 0).length
      expect(putOff).toBeGreaterThan(0)
      // Two pods with no supervisor: they went on all the while, and say nothing of a pause.
      for (const [i, p] of pods.entries()) {
        expect(await p.sum('runs')).toBeGreaterThan(podRuns[i]!)
        expect((await p.jobs()).some(j => 'putOff' in j || 'cutShort' in j)).toBe(false)
        expect((await p.idle()).paused).toBe(false)
      }

      // The supervisor died: nobody renews, and nobody ends it.
      await until('its runs go on by themselves', async () => (await m.sum('runs')) >= before + putOff)
      expect((await m.idle()).paused).toBe(false)
      // And asked to end it, at once.
      await m.ask('/drain')
      expect(await (await m.ask('/drain/end')).json()).toMatchObject({ paused: false })
      expect((await m.idle()).paused).toBe(false)
    } finally {
      await Promise.all([m, a, b].map(x => x.node.kill()))
    }
  }, 180_000)
})
