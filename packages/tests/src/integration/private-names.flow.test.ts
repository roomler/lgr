import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { forgetAllHomes, homeScope } from 'db/home/home'
import { DocFile, FencedExport, File, NodeState, OrgHome, OrgMove, RestoreRun } from 'db/models'
import { logger } from '../../../services/src/logger/logger'
import { buildFilesSidecar, restoreFilesSidecar, sizeToPack } from 'services/biz/backup/backup-files.service'
import { storeDocument } from 'services/biz/files/doc-store.service'
import { isOwnName, ownName } from 'services/biz/files/place-file'
import { sweepPrivateNames } from 'services/biz/files/private-names'
import { retentionTick } from 'services/biz/retention/retention.service'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'

/**
 * #1812: the names of our own (`.<id>.part`) that a server which ended in the middle left among an organisation's files. One goes only
 * where a row opens the same bytes under a real name; every other stays. And no backup or move carries any.
 */
const HOUR = 60 * 60 * 1000
const was = config.upload.dir
let TMP = ''
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { config.upload.dir = was; await teardownTestDB() }, 60_000)
beforeEach(() => { TMP = mkdtempSync(join(tmpdir(), 'lgr-private-names-')); config.upload.dir = TMP })
afterEach(async () => { if (TMP) rmSync(TMP, { recursive: true, force: true }); await clearCollections(); forgetAllHomes() }, 60_000)

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
/** ⚠ A name's own day cannot be set back, so the clock of the sweep goes on. */
const tomorrow = (hours = 25) => new Date(Date.now() + hours * HOUR)
const DAY = '2026-10-27'

async function shop() {
  const org = await createTestOrg()
  const [orgId, userId] = [String(org._id), String((await createTestUser(org._id))._id)]
  const docs = join(TMP, orgId, 'docs', DAY)
  mkdirSync(docs, { recursive: true })
  const up = async (content: string, name = 'scan.pdf') => {
    const bytes = new TextEncoder().encode(content)
    const { docFile } = await storeDocument(orgId, userId, { name, type: 'application/pdf', size: bytes.length, arrayBuffer: async () => bytes.buffer as ArrayBuffer }, { docDate: DAY })
    return { id: docFile._id, fileId: docFile.fileId, abs: join(TMP, ...docFile.currentPath.split('/')) }
  }
  /** One left behind: a second name of a file, or a file of its own with these bytes. */
  const left = (of: { link?: string; bytes?: string }, dir = docs) => {
    mkdirSync(dir, { recursive: true })
    const path = ownName(dir)
    if (of.link) linkSync(of.link, path)
    else writeFileSync(path, of.bytes!)
    return path
  }
  return { orgId, userId, docs, up, left }
}
type Shop = Awaited<ReturnType<typeof shop>>
const oid = () => new mongoose.Types.ObjectId()

it('a name of our own is told by all of it', () => {
  const id = randomUUID()
  expect([`.${id}.part`, `${id}.part`, `.${id}.pdf`, `.${id}.part.pdf`, `.restore-${id}.part`, '.x.part', `.${sha('x')}.part`, `a.${id}.part`, `.${id.slice(1)}.part`].map(isOwnName))
    .toEqual([true, false, false, false, false, false, false, false, false])
  expect(isOwnName(ownName('dir').split(/[\\/]/).pop()!)).toBe(true)
})

describe('one is taken away', () => {
  it('a day after, where a row opens the same file, or the same bytes, under a real name', async () => {
    const s = await shop()
    const paper = await s.up('one')
    const [link, copy, elsewhere] = [s.left({ link: paper.abs }), s.left({ bytes: 'one' }), s.left({ bytes: 'one' }, join(TMP, s.orgId, 'vat'))]
    // Of an earlier version: its upload's row opens it.
    await s.up('newer')
    const version = (await File.findOne({ _id: paper.fileId }).lean())!.storagePath
    expect(version).toContain('/versions/')
    expect(await sweepPrivateNames(tomorrow())).toBe(3)
    expect([link, copy, elsewhere].map(existsSync)).toEqual([false, false, false])
    expect([readFileSync(paper.abs, 'utf8'), readFileSync(join(TMP, version), 'utf8')]).toEqual(['newer', 'one'])
  })

  it('a document’s row is enough, and so is that of an upload', async () => {
    const s = await shop()
    const [a, b] = [await s.up('one'), await s.up('two', 'other.pdf')]
    await File.deleteOne({ _id: a.fileId })
    await DocFile.deleteOne({ _id: b.id })
    s.left({ link: a.abs })
    s.left({ link: b.abs })
    expect(await sweepPrivateNames(tomorrow())).toBe(2)
  })

  it('by the daily tick, which says how many; once a day', async () => {
    const s = await shop()
    const paper = await s.up('one')
    s.left({ link: paper.abs })
    expect((await retentionTick(tomorrow())).privateNamesTaken).toBe(1)
    const next = s.left({ link: paper.abs })
    expect([await sweepPrivateNames(tomorrow(40)), existsSync(next)]).toEqual([0, true])
    expect([await sweepPrivateNames(tomorrow(49)), existsSync(next)]).toEqual([1, false])
  })
})

describe('one stays', () => {
  const stays = async (path: string, now = tomorrow()) => {
    expect([await sweepPrivateNames(now), existsSync(path)]).toEqual([0, true])
  }

  it('while it is younger than a day, though the paper is old', async () => {
    const s = await shop()
    const path = s.left({ link: (await s.up('one')).abs })
    await stays(path, tomorrow(23))
    expect((await NodeState.findById(`private-names:${s.orgId}`).lean())!.value.kept).toEqual([])
  })

  it('where nothing else has its bytes', async () => {
    const s = await shop()
    await s.up('one')
    await stays(s.left({ bytes: 'the only one' }))
  })

  it('where the bytes stand under a real name that no row names', async () => {
    const s = await shop()
    writeFileSync(join(s.docs, 'loose.pdf'), 'loose')
    await stays(s.left({ link: join(s.docs, 'loose.pdf') }))
  })

  it('where a row is of these bytes and its file is gone, or holds others', async () => {
    const s = await shop()
    const paper = await s.up('one')
    const path = s.left({ link: paper.abs })
    rmSync(paper.abs)
    await stays(path)
    writeFileSync(paper.abs, 'damaged')
    await stays(path, tomorrow(49))
  })

  it('where the row that names the bytes says they are others', async () => {
    const s = await shop()
    const paper = await s.up('one')
    const path = s.left({ link: paper.abs })
    await Promise.all([DocFile.updateMany({ orgId: s.orgId }, { $set: { currentChecksum: sha('x') } }), File.updateMany({ orgId: s.orgId }, { $set: { sha256: sha('x') } })])
    await stays(path)
  })

  it('where the document is in the archive of its year', async () => {
    const s = await shop()
    const paper = await s.up('one')
    const path = s.left({ link: paper.abs })
    await DocFile.updateOne({ _id: paper.id }, { $set: { archived: true } })
    await File.deleteMany({ orgId: s.orgId })
    await stays(path)
  })

  it('where only another organisation has the paper, or a row names a name of ours', async () => {
    const [s, other] = [await shop(), await shop()]
    await other.up('one')
    const path = s.left({ bytes: 'one' })
    await stays(path)
    await File.create({ orgId: s.orgId, uploadedBy: s.userId, originalName: 'x', storagePath: `${s.orgId}/docs/${DAY}/${path.split(/[\\/]/).pop()}`, storageProvider: 'local', mimeType: 'x', size: 3, sha256: sha('one'), module: 'files' } as any)
    await stays(path, tomorrow(49))
  })

  it('where it is not a name of ours to the letter, or lies among the backups', async () => {
    const s = await shop()
    const paper = await s.up('one')
    const id = randomUUID()
    const others = [`.${id}.pdf`, `${id}.part`, `x.${id}.part`, `.restore-${id}.part`].map(n => join(s.docs, n))
    for (const path of others) linkSync(paper.abs, path)
    const backup = s.left({ link: paper.abs }, join(TMP, s.orgId, 'backups', 'moves'))
    expect([await sweepPrivateNames(tomorrow()), ...[...others, backup].map(existsSync)]).toEqual([0, true, true, true, true, true])
  })

  it('and is logged once', async () => {
    const s = await shop()
    const [a] = [s.left({ bytes: 'the only one' })]
    const warn = spyOn(logger, 'warn')
    const said = () => warn.mock.calls.splice(0).map(c => (c as any)[0]?.kept)
    try {
      await sweepPrivateNames(tomorrow())
      expect(said()).toEqual([[a.slice(join(TMP, s.orgId).length + 1).replaceAll('\\', '/')]])
      await sweepPrivateNames(tomorrow(49))
      expect(said()).toEqual([])
      s.left({ bytes: 'another' })
      await sweepPrivateNames(tomorrow(73))
      expect(said().map(k => k.length)).toEqual([1])
    } finally { warn.mockRestore() }
  })
})

describe('never while something is at work on the rows and the files', () => {
  const run = (s: Shop, over: object) => RestoreRun.collection.insertOne({ orgId: new mongoose.Types.ObjectId(s.orgId), mode: 'replace', status: 'running', startedAt: new Date(), aliveAt: new Date(), ...over } as any)
  const org = (s: Shop) => new mongoose.Types.ObjectId(s.orgId)
  const cases: Array<[string, (s: Shop) => Promise<unknown>, () => Promise<unknown>]> = [
    ['a restore', s => run(s, {}), () => RestoreRun.updateMany({}, { $set: { status: 'completed' } })],
    ['a merge', s => run(s, { mode: 'merge' }), () => RestoreRun.updateMany({}, { $set: { status: 'completed' } })],
    ['a move', s => OrgMove.collection.insertOne({ orgId: org(s), kind: 'to_global', state: 'verifying' } as any), () => OrgMove.updateMany({}, { $set: { state: 'done' } })],
    ['a move this server has in work', () => NodeState.create({ _id: 'move:x', value: { phase: 'importing' } } as any), () => NodeState.updateOne({ _id: 'move:x' }, { $set: { 'value.phase': 'active' } })],
    ['the import of a replaced server’s export', s => FencedExport.collection.insertOne({ orgId: org(s), import: { state: 'running' } } as any), () => FencedExport.collection.updateMany({}, { $set: { 'import.state': 'done' } })],
    ['the import of kept sales', s => NodeState.create({ _id: 'kept-import:x', value: { orgId: s.orgId, state: 'requested' } } as any), () => NodeState.updateOne({ _id: 'kept-import:x' }, { $set: { 'value.state': 'done' } })],
    ['a home that is elsewhere', async s => { await OrgHome.create({ orgId: s.orgId, home: 'master-x', epoch: 1, state: 'active' }) }, () => OrgHome.deleteMany({})],
    ['a home that freezes for a move', async s => { await OrgHome.create({ orgId: s.orgId, home: 'global', epoch: 0, state: 'freezing' }) }, () => OrgHome.deleteMany({})],
  ]
  for (const [what, begin, end] of cases) {
    it(`${what}: it stays, and goes at the next tick after`, async () => {
      const s = await shop()
      const path = s.left({ link: (await s.up('one')).abs })
      await begin(s)
      forgetAllHomes()
      expect([await sweepPrivateNames(tomorrow()), existsSync(path)]).toEqual([0, true])
      await end()
      forgetAllHomes()
      expect([await sweepPrivateNames(tomorrow()), existsSync(path)]).toEqual([1, false])
    })
  }

  it('a home that has just gone elsewhere, which the list of organisations does not know yet', async () => {
    const s = await shop()
    const path = s.left({ link: (await s.up('one')).abs })
    await homeScope('_id') // kept for a few seconds
    await OrgHome.create({ orgId: s.orgId, home: 'master-x', epoch: 1, state: 'active' })
    expect([await sweepPrivateNames(tomorrow()), existsSync(path)]).toEqual([0, true])
  })

  it('one that begins between two names keeps the second', async () => {
    const s = await shop()
    const { abs } = await s.up('one')
    const paths = [s.left({ link: abs }), s.left({ link: abs })]
    const real = DocFile.find
    let asked = 0
    const spy = spyOn(DocFile, 'find').mockImplementation(function (this: unknown, ...a: unknown[]) {
      const query = (real as any).apply(DocFile, a)
      if (++asked === 2) void run(s, {})
      return asked === 2 ? { lean: async () => { await Bun.sleep(50); return query.lean() } } : query
    } as any)
    try { expect(await sweepPrivateNames(tomorrow())).toBe(1) } finally { spy.mockRestore() }
    expect(paths.filter(existsSync)).toHaveLength(1)
  })

  it('a restore whose server ended, an inspection and another organisation’s restore do not hold it', async () => {
    const [s, other] = [await shop(), await shop()]
    s.left({ link: (await s.up('one')).abs })
    await run(s, { aliveAt: new Date(Date.now() - 10 * 60_000), startedAt: new Date(Date.now() - HOUR) })
    await run(s, { mode: 'inspect' })
    await run(other, {})
    expect(await sweepPrivateNames(tomorrow())).toBe(1)
  })
})

describe('a backup and a move', () => {
  it('leave it out, and do not count it', async () => {
    const s = await shop()
    const { abs } = await s.up('one')
    for (const root of ['docs', 'org'] as const) {
      const before = await sizeToPack(s.orgId, root === 'org')
      const path = s.left({ link: abs })
      expect(await sizeToPack(s.orgId, root === 'org')).toEqual(before)
      const built = await buildFilesSidecar(s.orgId, `b-${root}`, { root })
      expect([built.count, built.contentBytes]).toEqual([1, 3])
      rmSync(path)
    }
  })

  it('take it where it is the only name a paper has: the backup is all there is of it on an empty disk', async () => {
    const s = await shop()
    const { abs } = await s.up('one')
    const path = ownName(s.docs)
    renameSync(abs, path)
    for (const root of ['docs', 'org'] as const) {
      expect(await sizeToPack(s.orgId, root === 'org')).toMatchObject({ all: 3 })
      const built = await buildFilesSidecar(s.orgId, `only-${root}`, { root })
      expect([built.count, built.contentBytes]).toEqual([1, 3])
    }
  })

  it('one from before that holds it is restored as it was', async () => {
    const s = await shop()
    const { abs } = await s.up('one')
    const path = s.left({ bytes: 'left' })
    const rel = (p: string) => p.slice(join(TMP, s.orgId).length + 1).replaceAll('\\', '/')
    const built = await buildFilesSidecar(s.orgId, 'old', { entries: [abs, path].map(p => ({ path: rel(p), abs: p })) })
    rmSync(join(TMP, s.orgId, 'docs'), { recursive: true })
    expect(await restoreFilesSidecar(built.absolutePath, s.orgId)).toMatchObject({ written: 2, refused: [], checksumFailures: [] })
    expect([abs, path].map(p => readFileSync(p, 'utf8'))).toEqual(['one', 'left'])
    expect(dirname(path)).toBe(s.docs)
  })
})

it('an upload whose server ends in the middle leaves one, and a day later it is gone and the paper opens', async () => {
  const s = await shop()
  const real = DocFile.create
  let reached = () => {}
  const cut = new Promise<void>(r => { reached = r })
  const spy = spyOn(DocFile, 'create').mockImplementationOnce((async (...a: unknown[]) => { await (real as any).apply(DocFile, a); reached(); return new Promise(() => {}) }) as any)
  void s.up('one')
  await cut
  spy.mockRestore()
  const left = new Bun.Glob('**/.*.part').scanSync({ cwd: TMP, dot: true })
  expect([...left]).toHaveLength(1)
  expect(await sweepPrivateNames(tomorrow())).toBe(1)
  const doc = (await DocFile.findOne({ orgId: s.orgId }).lean())!
  expect(readFileSync(join(TMP, doc.currentPath), 'utf8')).toBe('one')
})
