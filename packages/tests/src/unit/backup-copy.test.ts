import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { localDisk, pushBundleToLocalPath } from 'services/biz/backup/backup-destinations.service'
import { atTheBackupFolder, FOLDER_SILENT, folderLimits, type AtFolder } from 'services/biz/backup/backup-folder'

/**
 * #1883: how a copy goes to the backup folder, by its calls on the files: what it holds open while it waits, what it closes, and who gets
 * the folder's turn next. `backup-folder-hangs.flow.test.ts` holds what a backup makes of it.
 */
const saved = { role: config.node.role, localPath: config.backup.localPath, sameAsData: localDisk.sameAsData, answerMs: folderLimits.answerMs }
const MB = 1 << 20
let share = ''
let file = ''
/** What every file handle is made of: its calls are watched there. */
let of: any
let real: { write: any; read: any; close: any; datasync: any; sync: any }

beforeAll(async () => {
  const handle = await open(import.meta.path, 'r')
  of = Object.getPrototypeOf(handle)
  await handle.close()
  real = { write: of.write, read: of.read, close: of.close, datasync: of.datasync, sync: of.sync }
})
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'lgr-backup-copy-'))
  share = join(dir, 'share')
  mkdirSync(share)
  file = join(dir, 'night')
  writeFileSync(file, Buffer.alloc(40 * MB, 7))
  ;(config.node as any).role = 'master'
  config.backup.localPath = share
  localDisk.sameAsData = async () => false
})
afterEach(() => {
  Object.assign(of, real)
  ;(config.node as any).role = saved.role
  config.backup.localPath = saved.localPath
  localDisk.sameAsData = saved.sameAsData
  folderLimits.answerMs = saved.answerMs
  if (share) rmSync(join(share, '..'), { recursive: true, force: true })
})

const copy = () => pushBundleToLocalPath({ orgId: 'x', manifest: { orgSlug: 'shop', kind: 'full' } as any, absolutePath: file, filename: 'lgr-shop-full-2026-12-30.ndjson.zst', sha256: 'x' })
const copies = () => readdirSync(share, { recursive: true }).map(String).filter(f => f.includes('.zst'))
/** The files on the share that this process holds open for writing: what a process started now is given a copy of. */
const openForWriting = () => readdirSync('/proc/self/fd').filter(fd => {
  try {
    if (!readlinkSync(`/proc/self/fd/${fd}`).startsWith(share)) return false
    return (parseInt(/^flags:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))![1]!, 8) & 3) !== 0
  } catch { return false }
})

describe('a copy to the backup folder (#1883)', () => {
  // A share takes the writes into memory at once. A flush waits with the file open; a close gives its descriptor back first, and waits then.
  it.skipIf(process.platform !== 'linux')('holds no file open for writing while it waits for the share, or a process started meanwhile stops the API', async () => {
    let inMemory = 0
    const waits: Array<{ megabytes: number; open: string[] }> = []
    const lands = () => {
      if (inMemory) waits.push({ megabytes: inMemory / MB, open: openForWriting() })
      inMemory = 0
    }
    let seen = 0
    of.write = async function (this: unknown, ...a: unknown[]) {
      const w = await real.write.apply(this, a)
      inMemory += w.bytesWritten
      seen = Math.max(seen, openForWriting().length)
      return w
    }
    for (const flush of ['datasync', 'sync'] as const) of[flush] = async function (this: unknown) { lands(); return real[flush].call(this) }
    of.close = async function (this: unknown) { await real.close.call(this); lands() }
    expect(await copy()).toMatchObject({ status: 'reached', bytes: 40 * MB })
    expect(seen).toBe(1)
    expect(waits).toEqual([16, 16, 8].map(megabytes => ({ megabytes, open: [] })))
  }, 60_000)

  it.each(['write', 'read'] as const)('closes its file though it was given up in a %s that came back late, and leaves no half copy', async call => {
    let back!: () => void
    let hung: unknown
    const closed: unknown[] = []
    of.close = async function (this: unknown) { closed.push(this); return real.close.call(this) }
    of[call] = async function (this: unknown, ...a: unknown[]) {
      // The copy's own reads of the file on this server are not the folder's.
      if (!hung && copies().length && (call === 'write' || (a[0] as Buffer).length === MB)) {
        hung = this
        await new Promise<void>(resolve => { back = resolve })
      }
      return real[call].apply(this, a)
    }
    folderLimits.answerMs = 300
    expect((await copy())!.reason).toStartWith(FOLDER_SILENT)
    expect(hung).toBeDefined()
    expect(closed).not.toContain(hung)
    back()
    for (let i = 0; i < 200 && copies().length; i++) await Bun.sleep(25)
    expect(copies()).toEqual([])
    expect(closed).toContain(hung)
  }, 60_000)
})

describe('the folder\'s turn (#1883)', () => {
  it('goes on to who waits behind a call that fails', async () => {
    let fail!: (e: Error) => void
    const first = captureRejection(atTheBackupFolder(share, there => there(() => new Promise<void>((_, no) => { fail = no }))))
    const second = atTheBackupFolder(share, there => there(async () => 'its turn'), { wholeMs: 2_000 })
    await Bun.sleep(20)
    fail(new Error('no space left'))
    expect((await first)?.message).toBe('no space left')
    expect(await second).toBe('its turn')
  }, 10_000)

  it('is given up after the visit\'s whole time, for one that somebody waits for, though each of its steps is quick', async () => {
    let steps = 0
    const visit = async (there: AtFolder) => { for (; steps < 40; steps++) await there(() => Bun.sleep(50)) }
    const began = performance.now()
    expect((await captureRejection(atTheBackupFolder(share, visit, { wholeMs: 400 })))?.message).toStartWith(FOLDER_SILENT)
    expect(performance.now() - began).toBeLessThan(1_500)
    expect(existsSync(share)).toBe(true)
  }, 10_000)
})
