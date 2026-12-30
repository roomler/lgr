import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { constants, setPriority, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mongoose } from 'db/connection'
import { logger } from '../../logger/logger.js'
import type { BackupBundleManifest } from './backup-bundle.types.js'
import { BUNDLE_LIMITS } from './bundle-file.js'
import { bsonOf, docsOf, frame, frames, type Frame } from './bundle-frames.js'
import { castForInsert } from './restore-cast.js'

export { BUNDLE_LIMITS }

/**
 * #1729: a bundle's rows for a restore, read in pieces by a process of its own (`bundle-reader.ts`), with a limit of memory and
 * time. Past either it is ended, and the restore hears of it as an error in words.
 */
export interface BundleRows {
  /** The sections, in the bundle's order. */
  names(): string[]
  count(name: string): number
  /** A section's rows some at a time: the only way to read one that grows with the organisation. */
  batches(name: string): AsyncIterable<any[]>
  /** A small section whole (the people, the roles, the numbering). Refused where it is not small. */
  whole(name: string): Promise<any[]>
  /** The documents as they are inserted: cast by their model. */
  cast(name: string, docs: any[]): Promise<any[]>
}

export interface OpenedBundle extends BundleRows {
  manifest: BackupBundleManifest
  /** The SHA-256 of the file as it was read. */
  sha256: string
  /** What the bundle's rows take unpacked. */
  bytes: number
  /** The id and the hash of each row, for an inspection (`row-hash.ts`), and whether it names a cost of its lines (#1773). An id that names no document is null. */
  hashes(name: string): AsyncIterable<Array<[id: unknown, hash: string, costed: boolean]>>
  /** Gives every row a new id, but those of the sections named; `remap` then rewrites documents onto `to` with them. */
  giveIds(without: string[]): Promise<void>
  remap(docs: any[], to: string, origin: string): Promise<any[]>
  /** Casts every long row once and keeps none: a safety copy that cannot be put back is found out before it is needed. */
  rehearse(): Promise<void>
  /** By when it has to be done with everything (`performance.now()`). */
  endsAt(at: number): void
  close(): Promise<void>
}

const MB = 1024 * 1024
/** What the reading process may hold: beside the server at its most (500 MB with a restore), in a pod of 2 GiB. */
export const READER = { memory: 768 * MB, watchMs: 200, stepMs: 2 * 60_000, openMs: 10 * 60_000 }
/** What a section read whole may hold, on the disk and in memory. */
const WHOLE = { bytes: 32 * MB, weight: 128 * MB }

/** The reading process was ended, or ended by itself. `Nothing was changed` is for the caller to say, who knows. */
export class ReaderEndedError extends Error {
  override name = 'ReaderEndedError'
}

/** The rows of a map already in memory, for what is not read from a bundle. */
export function rowsOf(map: Map<string, any[]>): BundleRows {
  return {
    names: () => [...map.keys()],
    count: name => map.get(name)?.length ?? 0,
    whole: async name => map.get(name) ?? [],
    async* batches(name) { if (map.get(name)?.length) yield map.get(name)! },
    cast: async (name, docs) => castForInsert(name, docs),
  }
}

function rowsIn(bytes: Buffer): any[] {
  const rows: any[] = []
  for (let from = 0; from < bytes.length;) {
    const end = bytes.indexOf(0x0a, from)
    rows.push(JSON.parse(bytes.toString('utf8', from, end)))
    from = end + 1
  }
  return rows
}

/** In a package it stands beside the server's own file (`scripts/lib/server-package.ts`), in a checkout beside this one. */
const reader = () => [join(import.meta.dir, 'bundle-reader.js'), join(import.meta.dir, 'bundle-reader.ts')].find(existsSync)!

/** All it is told of where it runs. ⚠ Never the server's own environment: its secrets are in there. */
export function readerEnv(): Record<string, string> {
  const env: Record<string, string> = { NODE_ENV: 'bundle-reader', PATH: process.env.PATH ?? '' }
  for (const name of ['SystemRoot', 'TEMP', 'TMPDIR']) if (process.env[name]) env[name] = process.env[name]!
  return env
}

function start(): ChildProcess {
  const args = ['--smol', '--no-env-file', reader()]
  const env = readerEnv()
  const opts = { cwd: tmpdir(), env, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true }
  if (process.platform !== 'linux') return spawn(process.execPath, args, { ...opts, env: { ...env, READER_MEMORY_WATCH: String(READER.memory) } })
  // The kernel keeps the limit of memory; `look` sees to what is left of it.
  // ⚠ It counts what is reserved, used or not, and the engine reserves far more than it uses. Its compiler needs its room, or it reads
  // fifty times slower and says nothing; the other two would take 300 MB of the limit.
  const linux = {
    ...env, BUN_JSC_jitMemoryReservationSize: String(64 * MB), BUN_JSC_structureHeapSizeInKB: String(64 * 1024), MIMALLOC_ARENA_EAGER_COMMIT: '0',
  }
  return spawn('/bin/sh', ['-c', 'ulimit -d "$1" && shift && exec "$@"', 'sh', String(READER.memory / 1024), process.execPath, ...args], { ...opts, env: linux })
}

/** The process and its one question at a time. */
class Reader {
  private readonly child = start()
  private readonly answers: AsyncGenerator<Frame>
  private readonly gone: Promise<void>
  private why = ''
  private answered = false
  private said = ''
  private watch: ReturnType<typeof setInterval>
  private turn: Promise<unknown> = Promise.resolve()
  end = Infinity

  /** `own`: the way back takes the time it takes. */
  constructor(private readonly own: boolean) {
    this.answers = frames(this.child.stdout as AsyncIterable<Uint8Array>)
    this.gone = new Promise(resolve => { this.child.once('close', () => resolve()); this.child.once('error', () => resolve()) })
    this.child.on('error', e => { this.said = e.message })
    this.child.stdin!.on('error', () => { /* it has ended: its exit says why */ })
    this.child.stderr!.on('data', (d: Buffer) => { this.said = (this.said + d.toString('utf8')).slice(-2000) })
    // Everybody who works in the server comes first.
    try { setPriority(this.child.pid!, constants.priority.PRIORITY_LOW) } catch { /* it has ended already */ }
    this.watch = setInterval(() => void this.look(), READER.watchMs)
    this.watch.unref?.()
  }

  private async look(): Promise<void> {
    if (process.platform !== 'linux') return
    const pages = Number((await readFile(`/proc/${this.child.pid}/statm`, 'utf8').catch(() => /* it has ended */ '')).split(' ')[1])
    if (pages * 4096 > READER.memory) this.stop('memory')
  }

  stop(why: 'memory' | 'time'): void {
    this.why ||= why
    this.child.kill('SIGKILL')
  }

  ask(about: { do: string; [key: string]: unknown }, bytes?: Uint8Array): Promise<Frame> {
    const asked = this.turn.then(() => this.answer(about, bytes))
    this.turn = asked.catch(() => { /* its own caller hears of it */ })
    return asked
  }

  private async answer(about: { do: string }, bytes?: Uint8Array): Promise<Frame> {
    const ms = this.own ? Infinity : Math.min(this.end - performance.now(), about.do === 'open' ? READER.openMs : READER.stepMs)
    const timer = ms === Infinity ? undefined : setTimeout(() => this.stop('time'), Math.max(0, ms))
    try {
      this.child.stdin!.write(frame(about, bytes))
      const next = await this.answers.next().catch(() => /* cut short: told below, from how it ended */ null)
      if (!next || next.done) throw await this.ended()
      this.answered = true
      if (next.value.about.memory) this.why ||= 'memory'
      if (next.value.about.error !== undefined) throw this.why ? await this.ended() : new Error(next.value.about.error)
      return next.value
    } finally {
      clearTimeout(timer)
    }
  }

  private async ended(): Promise<Error> {
    this.child.kill('SIGKILL')
    await this.gone
    logger.warn({ why: this.why || 'by itself', exit: this.child.exitCode, signal: this.child.signalCode, said: this.said.slice(0, 500) }, 'The process that reads a bundle for a restore has ended')
    if (this.why === 'time') return new ReaderEndedError('this backup takes longer to read than a restore may take')
    // By itself, and it had worked: the kernel refused it more memory, and the engine ends at that.
    return new ReaderEndedError(this.why || this.answered ? 'this backup needs more memory to be read than a restore may take' : 'the process that reads this backup could not work')
  }

  async close(): Promise<void> {
    clearInterval(this.watch)
    // Its stdin at its end is how it is told to go. What still works then is of no use to anyone.
    this.child.stdin!.end()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000)
    await this.gone
    clearTimeout(timer)
  }
}

/**
 * Opens a bundle for a restore. Throws, in words, for one that does not agree with its manifest or that holds more than a restore
 * reads. `own`: this server's safety copy, which is read back whatever it holds. The caller closes it.
 */
export async function openBundle(absolutePath: string, opts: { expectedSha?: string; own?: boolean } = {}): Promise<OpenedBundle> {
  const process_ = new Reader(!!opts.own)
  const spool = join(dirname(absolutePath), `.${crypto.randomUUID()}.rows`)
  const close = async () => {
    await process_.close()
    await rm(spool, { force: true })   // where it was ended before it could, or could not while it was open (Windows)
  }
  const BSON = mongoose.mongo.BSON
  try {
    const { about } = await process_.ask({ do: 'open', path: absolutePath, spool, expectedSha: opts.expectedSha, own: !!opts.own, limits: BUNDLE_LIMITS })
    const sections = new Map<string, { count: number; bytes: number }>(about.sections.map((s: any) => [s.name, s]))
    async function* pieces(what: 'read' | 'hashes', name: string): AsyncGenerator<Frame> {
      if (!sections.get(name)?.count) return
      for (let from: number | null = null; ;) {
        const said: Frame = await process_.ask({ do: what, name, from })
        yield said
        if ((from = said.about.next) === null) return
      }
    }
    async function* batches(name: string): AsyncGenerator<any[]> {
      for await (const { bytes } of pieces('read', name)) yield rowsIn(bytes)
    }
    return {
      manifest: about.manifest,
      sha256: about.sha256,
      bytes: about.sections.reduce((n: number, s: any) => n + s.bytes, 0),
      names: () => [...sections.keys()],
      count: name => sections.get(name)?.count ?? 0,
      batches,
      async whole(name) {
        const s = sections.get(name)
        const more = () => new Error(`this backup holds more in "${name}" (${s!.count} rows) than an organisation has. Nothing was changed`)
        if (s && s.bytes > WHOLE.bytes) throw more()
        const rows: any[] = []
        let weight = 0
        for await (const { about: said, bytes } of pieces('read', name)) {
          if ((weight += said.weight) > WHOLE.weight) throw more()
          for (const row of rowsIn(bytes)) rows.push(row)
        }
        return rows
      },
      async* hashes(name) { for await (const { about: said } of pieces('hashes', name)) yield said.rows },
      async cast(name, docs) {
        if (!docs.length) return []
        return docsOf(BSON, (await process_.ask({ do: 'cast', name }, bsonOf(BSON, docs, { ignoreUndefined: true }))).bytes, true)
      },
      async rehearse() { await process_.ask({ do: 'rehearse' }) },
      async giveIds(without) { await process_.ask({ do: 'ids', without }) },
      async remap(docs, to, origin) {
        if (!docs.length) return []
        return docsOf(BSON, (await process_.ask({ do: 'remap', to, origin }, bsonOf(BSON, docs, { ignoreUndefined: true }))).bytes, false)
      },
      endsAt(at) { process_.end = at },
      close,
    }
  } catch (e) {
    await close()
    throw e
  }
}
