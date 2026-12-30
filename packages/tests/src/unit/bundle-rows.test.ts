import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { config } from 'config'
import { BUNDLE_LIMITS, READER, openBundle, readerEnv } from 'services/biz/backup/bundle-rows'
import { inTurn } from 'services/biz/backup/restore-queue'
import { admitUpload, pruneUploads, uploadStagingDir } from 'services/biz/backup/backup-uploads'
import { asKept } from 'services/biz/backup/restore-report'
import { captureRejection } from '../helpers/capture-rejection'

/** #1729: a restore reads its backup in a process of its own, in pieces, with a limit of memory and time: the same rows, in batches. */

let dir = ''
const uploadDir = config.upload.dir
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lgr-bundle-rows-'))
  config.upload.dir = dir
})
afterAll(() => {
  config.upload.dir = uploadDir
  if (dir) rmSync(dir, { recursive: true, force: true })
})

let n = 0
/** A bundle of these sections, each given as its lines, with a manifest that is right about it. */
function bundle(sections: Array<[string, string[]]>, end = '\n'): string {
  const collections = sections.map(([name, lines]) => ({ name, count: lines.length, bytes: 1, sha256: createHash('sha256').update(lines.map(l => l + '\n').join('')).digest('hex') }))
  const text = [
    JSON.stringify({ format: 'lgr-backup-1', manifest: { format: 'lgr-backup-1', orgId: 'x', collections } }),
    ...sections.flatMap(([name, lines]) => [JSON.stringify({ $collection: name, count: lines.length }), ...lines]),
  ].join('\n') + end
  const file = join(dir, `${++n}.zst`)
  writeFileSync(file, zlib.zstdCompressSync(Buffer.from(text)))
  return file
}
const said = async (file: string) => String((await captureRejection(openBundle(file))).message)
const leftOpen = () => readdirSync(dir).filter(f => f.endsWith('.rows'))

describe('the rows of a bundle (#1729)', () => {
  it('are what was written, across the pieces it unpacks in, in batches', async () => {
    const texts = ['Болт, "M8" \\ {[,]}', '\\"', 'ред\nвтори', '', '{"$collection":"Trap"}']
    const rows = Array.from({ length: 30_000 }, (_, i) => ({ _id: String(i), t: texts[i % 5].repeat(1 + (i % 40)), n: i / 7, none: null, l: [i, {}, []] }))
    const wide = { _id: 'wide', t: 'Стока '.repeat(500_000) }
    for (const end of ['\n', '']) {
      const opened = await openBundle(bundle([['Contact', rows.map(r => JSON.stringify(r))], ['Product', [JSON.stringify(wide)]], ['Role', []], ['Tag', ['{"a":1}']]], end))
      try {
        expect(opened.names()).toEqual(['Contact', 'Product', 'Role', 'Tag'])
        expect(opened.names().map(opened.count)).toEqual([30_000, 1, 0, 1])
        const read: any[] = []
        for await (const batch of opened.batches('Contact')) {
          expect(batch.length).toBeLessThanOrEqual(500)
          read.push(...batch)
        }
        expect(Bun.deepEquals(read, rows)).toBe(true)
        expect((await opened.whole('Product'))[0].t === wide.t).toBe(true)
        expect(await opened.whole('Tag')).toEqual([{ a: 1 }])
        expect(await opened.whole('Absent')).toEqual([])
      } finally {
        await opened.close()
      }
    }
    expect(leftOpen()).toEqual([])
  }, 60_000)

  it('in a record larger than the database stores are refused in words, whatever it is large by', async () => {
    const larger = /^this backup has a record larger than the database stores\. Nothing was changed$/
    expect(await said(bundle([['Product', [`{"a":[${'{},'.repeat(3_000_000)}{}]}`]]]))).toMatch(larger)
    expect(await said(bundle([['Product', [`{"a":"${'x'.repeat(BUNDLE_LIMITS.rowBytes)}"}`]]]))).toMatch(larger)
    // A comma in a text is no value, after a quote in it neither.
    const text = await openBundle(bundle([['Product', [`{"a":"${',{['.repeat(400_000)}"}`, JSON.stringify({ a: '",,,,'.repeat(300_000) })]]]))
    expect(text.count('Product')).toBe(2)
    await text.close()
    expect(leftOpen()).toEqual([])
  }, 60_000)

  it('with many values each come in smaller batches, and a section that is read whole has a limit', async () => {
    const row = `{"a":[${'{},'.repeat(100_000)}{}]}`
    const opened = await openBundle(bundle([['Identity', Array(20).fill(row)]]))
    try {
      const sizes: number[] = []
      for await (const batch of opened.batches('Identity')) sizes.push(batch.length)
      expect(sizes).toEqual(Array(20).fill(1))
      expect(String((await captureRejection(opened.whole('Identity'))).message)).toMatch(/^this backup holds more in "Identity" \(20 rows\) than an organisation has/)
    } finally {
      await opened.close()
    }
  })

  it('are refused where the bundle does not agree with itself, or has too many', async () => {
    const good = bundle([['Contact', ['{"a":1}', '{"a":2}']]])
    const text = zlib.zstdDecompressSync(await Bun.file(good).bytes()).toString()
    const changed = (to: string) => { const f = join(dir, `${++n}.zst`); writeFileSync(f, zlib.zstdCompressSync(Buffer.from(to))); return f }
    expect(await said(changed(text.replace('{"a":2}', '{"a":3}')))).toBe('bundle failed verification: Contact: section sha256 mismatch')
    expect(await said(changed(text.replace('{"a":2}\n', '')))).toMatch(/^bundle failed verification: Contact: manifest says 2, bundle holds 1/)
    expect(await said(changed(text + '{"$collection":"Contact"}\n{"a":9}\n'))).toBe('bundle failed verification: Contact: in the bundle twice')
    expect(await said(changed(text + '{"$collection":"Org"}\n{"a":9}\n'))).toMatch(/Org: present in the bundle but absent from the manifest/)
    expect(await said(changed('{"format":"other"}\n'))).toBe('not an lgr-backup-1 bundle')
    expect(await said(changed(''))).toBe('the bundle has no header')
    const noise = join(dir, 'noise.zst')
    writeFileSync(noise, crypto.getRandomValues(new Uint8Array(50_000)))
    expect(await said(noise)).toMatch(/^bundle failed verification: the file does not unpack/)
    expect(String((await captureRejection(openBundle(good, { expectedSha: 'no' }))).message)).toBe('bundle failed verification: bundle sha256 does not match the recorded value')
    const were = { ...BUNDLE_LIMITS }
    BUNDLE_LIMITS.values = 1
    try {
      expect(await said(good)).toBe('this backup holds more than a restore reads. Nothing was changed')
      BUNDLE_LIMITS.rows = 1
      expect(await said(good)).toBe('this backup holds more than 1 records, the most a restore reads. Nothing was changed')
      // This server's own safety copy is read back whatever it holds.
      await (await openBundle(good, { own: true })).close()
    } finally {
      Object.assign(BUNDLE_LIMITS, were)
    }
    expect(leftOpen()).toEqual([])
  })
})

describe('the limits a bundle is read within (#1729)', () => {
  const header = (more: object) => {
    const f = join(dir, `${++n}.zst`)
    writeFileSync(f, zlib.zstdCompressSync(Buffer.from(JSON.stringify({ format: 'lgr-backup-1', manifest: { format: 'lgr-backup-1', orgId: 'x', collections: [], ...more } }) + '\n')))
    return f
  }

  it('a row, a name and a text of its header each have a length, and one over it is refused in words', async () => {
    const weight = BUNDLE_LIMITS.rowWeight
    BUNDLE_LIMITS.rowWeight = 10_000
    const many = await openBundle(bundle([['Product', ['{"a":1}', JSON.stringify({ a: Array(1000).fill(1) })]]])).finally(() => { BUNDLE_LIMITS.rowWeight = weight })
    try {
      const read = async () => { for await (const _ of many.batches('Product')) { /* the second one is refused */ } }
      expect(String((await captureRejection(read())).message)).toBe('this backup has a record larger than the database stores. Nothing was changed')
    } finally { await many.close() }
    expect(await said(bundle([['x'.repeat(5_000_000), ['{"a":1}']]]))).toMatch(/^the header of this backup/)
    const text = zlib.zstdDecompressSync(await Bun.file(bundle([['Contact', ['{"a":1}']]])).bytes()).toString()
    for (const name of ['y'.repeat(500), 'y'.repeat(3_000_000)]) {
      const f = join(dir, `${++n}.zst`)
      writeFileSync(f, zlib.zstdCompressSync(Buffer.from(`${text}{"$collection":"${name}"}\n{"a":1}\n`)))
      expect(await said(f)).toBe('this backup names a kind of records in a way this server never does. Nothing was changed')
    }
    for (const more of [{ orgSlug: 'z'.repeat(501) }, { orgSlug: { a: 1 } }, { appImageTag: 'z'.repeat(900_000) }, { collections: [{ name: 'z'.repeat(101), sha256: '' }] }]) {
      expect(await said(header(more))).toBe('the header of this backup is not one this server writes. Nothing was changed')
    }
    expect(await said(header({ orgSlug: 'z'.repeat(2_000_000) }))).toMatch(/^the header of this backup is larger/)
    expect(await said(header({ more: Array(200_000).fill({}) }))).toMatch(/^the header of this backup is larger/)
    // What it does not know is not kept.
    const opened = await openBundle(header({ note: 'z'.repeat(1000), orgSlug: 'shop' }))
    expect(opened.manifest).toEqual({ format: 'lgr-backup-1', orgId: 'x', orgSlug: 'shop', collections: [] } as any)
    await opened.close()
    expect(leftOpen()).toEqual([])
  }, 60_000)

  it('past its limit of memory the reading ends as an error in words', async () => {
    // Read as this server's own: with no limit of a row, so that only the process's stands.
    const were = READER.memory
    READER.memory = 400 * 1024 * 1024
    const opened = await openBundle(bundle([['Product', ['{"a":1}', JSON.stringify({ a: Array(8_000_000).fill({}) })]]]), { own: true }).finally(() => { READER.memory = were })
    const before = process.memoryUsage.rss()
    try {
      const read = async () => { for await (const _ of opened.batches('Product')) { /* the second one is over it */ } }
      const ended = await captureRejection(read())
      expect([ended.name, ended.message]).toEqual(['ReaderEndedError', 'this backup needs more memory to be read than a restore may take'])
      expect((await captureRejection(opened.whole('Product'))).name).toBe('ReaderEndedError')
    } finally { await opened.close() }
    expect(process.memoryUsage.rss() - before).toBeLessThan(200 * 1024 * 1024)
    expect(leftOpen()).toEqual([])
  }, 60_000)

  it('its process is told of no secret: only where it runs', () => {
    expect(Object.keys(readerEnv()).filter(k => !['NODE_ENV', 'PATH', 'SystemRoot', 'TEMP', 'TMPDIR'].includes(k))).toEqual([])
  })

  it('a cast works beside everything else', async () => {
    const opened = await openBundle(bundle([['Product', ['{"a":1}']]]))
    let longest = 0
    let last = performance.now()
    const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now() }, 5)
    try {
      const began = performance.now()
      const [row] = await opened.cast('Invoice', [{ _id: '68b1f0c4e8a1b2c3d4e5f601', orgId: '68b1f0c4e8a1b2c3d4e5f602', total: 2, issueDate: '2026-12-01T00:00:00.000Z', lines: Array.from({ length: 100_000 }, () => ({})) }])
      expect(performance.now() - began).toBeGreaterThan(3 * longest)
      expect([row._id.toHexString(), row.orgId.toHexString(), row.issueDate, Number(row.total), row.lines.length]).toEqual(['68b1f0c4e8a1b2c3d4e5f601', '68b1f0c4e8a1b2c3d4e5f602', new Date('2026-12-01T00:00:00.000Z'), 2, 100_000])
    } finally { clearInterval(beat); await opened.close() }
  }, 60_000)

  it('what a run keeps of it has a length', () => {
    const at = new Date()
    const kept = asKept({ error: 'x'.repeat(9999), at, warnings: Array(9999).fill('y'), list: [{ name: 'z'.repeat(9999), n: 1 }] })
    expect([kept.error.length, kept.at, kept.warnings.length, kept.list[0]!.name.length, kept.list[0]!.n]).toEqual([1001, at, 500, 1001, 1])
  })
})

describe('inspections and restores of one server (#1729)', () => {
  const order: string[] = []
  const work = (name: string, fails = false) => async () => {
    order.push(`${name} begins`)
    await Bun.sleep(30)
    order.push(`${name} ends`)
    if (fails) throw new Error('broken')
    return name
  }
  it('work one at a time, the next after one that failed too, and each is told how many are before it', async () => {
    const heard: string[] = []
    const of = (orgId: string) => ({ orgId, person: `p-${orgId}`, moved: (ahead: number) => { heard.push(`${orgId}${ahead}`) } })
    const first = captureRejection(inTurn(of('a'), work('a', true)))
    const second = inTurn(of('b'), work('b'))
    const third = inTurn(of('c'), work('c'))
    expect((await captureRejection(inTurn({ orgId: 'b', person: 'other' }, work('b again')))).code).toBe('restore_in_line')
    expect(String((await first).message)).toBe('broken')
    expect([await second, await third]).toEqual(['b', 'c'])
    expect(order.splice(0)).toEqual(['a begins', 'a ends', 'b begins', 'b ends', 'c begins', 'c ends'])
    expect(heard).toEqual(['b1', 'c2', 'c1', 'b0', 'c0'])
    expect(await inTurn(of('b'), work('b later'))).toBe('b later')
  })
  it('give a person one place, whatever organisations they are in, and the line an end', async () => {
    const mine = inTurn({ orgId: 'a', person: 'me' }, work('a'))
    const refused = await captureRejection(inTurn({ orgId: 'b', person: 'me' }, work('b')))
    expect([refused.code, refused.message]).toEqual(['restore_person_in_line', expect.stringMatching(/^you have an inspection or a restore of another organisation .*Nothing was changed$/)])
    const others = Array.from({ length: 9 }, (_, i) => inTurn({ orgId: `o${i}`, person: `p${i}` }, async () => i))
    expect((await captureRejection(inTurn({ orgId: 'late', person: 'late' }, work('late')))).code).toBe('restore_line_full')
    expect([await mine, ...await Promise.all(others)]).toEqual(['a', 0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(await inTurn({ orgId: 'late', person: 'late' }, work('late'))).toBe('late')
  })
})

describe('uploaded bundles on the disk (#1729)', () => {
  const put = (name: string, hoursOld: number, org = 'o1') => {
    mkdirSync(uploadStagingDir(org), { recursive: true })
    const f = join(uploadStagingDir(org), name)
    writeFileSync(f, 'x')
    utimesSync(f, new Date(), new Date(Date.now() - hoursOld * 3_600_000))
  }
  it('keep the newest three for three days; what a dead server left half written goes, what still arrives stays', async () => {
    for (const [name, h] of [['5.zst', 5], ['4.zst', 4], ['3.zst', 3], ['2.zst', 2], ['.a.part', 2], ['.b.part', 0], ['.c.rows', 2], ['.d.rows', 30]] as const) put(name, h)
    put('old.zst', 80, 'o2')
    expect((await pruneUploads('o1')).sort()).toEqual(['.a.part', '.d.rows', '5.zst'])
    expect(await pruneUploads('o2')).toEqual(['old.zst'])
    expect(readdirSync(uploadStagingDir('o1')).sort()).toEqual(['.b.part', '.c.rows', '2.zst', '3.zst', '4.zst'])
  })
  it('are let in one at a time for an organisation, with room made for one more, and only while the disk has its reserve', async () => {
    for (let h = 1; h < 5; h++) put(`${h}.zst`, h, 'o3')
    const ended = await admitUpload('o3', 10)
    expect(readdirSync(uploadStagingDir('o3')).sort()).toEqual(['1.zst', '2.zst'])
    expect((await captureRejection(admitUpload('o3', 10))).code).toBe('backup_upload_running')
    // What another organisation still sends has its room already.
    const disk = await statfs(dir)
    const most = disk.bavail * disk.bsize - Math.min(5 * 1024 ** 3, disk.blocks * disk.bsize * 0.1) - 1e9
    if (most > 0) {
      const large = await admitUpload('o4', most / 2)
      expect((await captureRejection(admitUpload('o5', most / 2 + 2e9))).code).toBe('backup_upload_no_room')
      large()
      ;(await admitUpload('o5', most / 2 + 1e9))()
    }
    ended()
    expect((await captureRejection(admitUpload('o3', 1e18))).code).toBe('backup_upload_no_room')
    ;(await admitUpload('o3', 10))()
  })
})
