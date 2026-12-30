/**
 * One rule for what is done to a stored file at the same moment (#1797), by two people or by two processes:
 *
 *   Whoever writes a path into a row, or takes a name from a file, holds the file by a name of their own meanwhile, and looks at the end
 *   whether the rows open it, until nothing is left to mend (`settle`).
 *
 * The document's row, its upload's row (`File`) and the names on the disk are three writes, so no order of steps is safe by itself. But the
 * last one to write anything looks after that write, with the file in hand: so it holds in every order. No lock, and none to wait for
 * when a server dies.
 *
 * ⚠ A row follows a file by what is in it (`currentChecksum`, `sha256`), never by the path alone: by the time of the write another paper can
 * have that name.
 */
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { FilterQuery } from 'mongoose'
import { DocFile, File as FileModel, type IFile } from 'db/models'
import { logger } from '../../logger/logger.js'
import { isHeldForAMoment, renameOnceFree } from '../backup/whole-file.js'
import { fileAt, nameToo, namesFrom, ownName } from './place-file.js'
import { resolveStored, toStored } from './stored-path.js'

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code

export const sha256 = (buf: ArrayBuffer | Uint8Array) => createHash('sha256').update(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).digest('hex')

/** The checksum of the file there, or null when there is none. ⚠ One that cannot be read throws: it is not a missing one. */
export async function sha256At(path: string): Promise<string | null> {
  try { return sha256(await Bun.file(path).arrayBuffer()) } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    throw e
  }
}

/** A file held by a name of our own, so that its bytes stay whatever happens to its other names. */
export interface Held {
  path: string
  /** Which file it is (`fileAt`). */
  id: string
  /** Ours: another only on a disk that knows no second names, where it is a copy. */
  own: string
  /** The files its names are that we gave it (`giveName`): on such a disk each is a copy again. */
  given: Set<string>
  sum: string
  /** It could not be settled: its last name is not taken away. */
  open?: boolean
}

/** Whether a file is the one we hold. */
export const isHeld = (held: Held, file: { id: string } | null) => file?.id === held.id || file?.id === held.own

/** Gives the file we hold the name `to` as well, where none stands (`nameToo`). */
export async function giveName(held: Held, to: string): Promise<string | null> {
  const id = await nameToo(held.path, held.own, to)
  if (id) held.given.add(id)
  return id
}

/** Holds the file at `abs`; null when nothing is there. */
export async function hold(abs: string): Promise<Held | null> {
  for (;;) {
    const was = await fileAt(abs)
    if (!was) return null
    const path = ownName(dirname(abs))
    try {
      await nameToo(abs, was.id, path)
      // The one we looked at, not one that came to its place meanwhile.
      const own = (await fileAt(path))!.id
      if (own === was.id || (await fileAt(abs))?.id === was.id) return { path, id: was.id, own, given: new Set(), sum: (await sha256At(path))! }
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') { await rm(path, { force: true }); throw e }
    }
    await rm(path, { force: true })
  }
}

/** Writes a new file whole under a name of our own in `dir`. */
export async function holdNew(dir: string, bytes: Uint8Array, sum: string): Promise<Held> {
  const path = ownName(dir)
  try {
    await Bun.write(path, bytes)
    const { id } = (await fileAt(path))!
    return { path, id, own: id, given: new Set(), sum }
  } catch (e) {
    await rm(path, { force: true })
    throw e
  }
}

export async function letGo(held: Held): Promise<void> {
  if (held.open && (await fileAt(held.path))?.names === 1) return logger.error({ path: held.path }, 'a stored file has this name only: no row could be made to open it')
  await rm(held.path, { force: true })
}

/** A document, and the upload its file came with: either is enough. */
export interface Rows { doc?: unknown; file?: unknown }

/** Whether a document other than this one names the file. */
export const isAnothers = (orgId: string, id: unknown, abs: string) => DocFile.exists({ orgId, currentPath: toStored(abs), _id: { $ne: id } })

/**
 * Looks at the rows of a file until they open it, and mends what does not: the document's row names a place with its bytes, and its upload's
 * row the same place. Of an upload that is an earlier version by now, its own row. ⚠ After the last write, and before `letGo`. Says where
 * the document's row names it now, or null when it is not that document's file any more.
 */
export async function settle(orgId: string, rows: Rows, held: Held): Promise<string | null> {
  try {
    for (let tries = 0; tries < 60; tries++) {
      if (tries > 5) await Bun.sleep(tries)
      try {
        const looked = await lookAndMend(orgId, rows, held)
        if (looked) return looked.at
      } catch (e) {
        if (!isHeldForAMoment(e)) throw e
      }
    }
    throw new Error('A stored file and its rows did not come to rest')
  } catch (e) {
    held.open = true
    throw e
  }
}

/** Null when something was written: look again. */
async function lookAndMend(orgId: string, rows: Rows, held: Held): Promise<{ at: string | null } | null> {
  const doc = await DocFile.findOne({ orgId, ...(rows.doc ? { _id: rows.doc } : {}), ...(rows.file ? { fileId: rows.file } : {}) }, { currentPath: 1, currentChecksum: 1, archived: 1 }).lean()
  const file = rows.file ? await FileModel.findOne({ orgId, _id: rows.file }, { storagePath: 1, sha256: 1 }).lean() : null
  const at = doc?.currentPath ?? file?.storagePath
  // Removed meanwhile, or in the archive of its year, which has the bytes.
  if (!at || doc?.archived) return { at: null }
  const sum = doc?.currentChecksum ?? file?.sha256
  const abs = resolveStored(at, orgId)
  const names = async (now: string, was: string) => doc
    ? (await DocFile.updateOne({ orgId, _id: doc._id, currentPath: was, currentChecksum: doc.currentChecksum }, { $set: { currentPath: now } })).matchedCount
    : (await FileModel.updateOne({ orgId, _id: rows.file, storagePath: was }, { $set: { storagePath: now } })).matchedCount

  if (await isThere(orgId, doc?._id, abs, sum, held)) {
    if (!doc || !file || file.storagePath === at) return { at: doc ? at : null }
    await FileModel.updateOne({ orgId, _id: file._id, storagePath: file.storagePath }, { $set: { storagePath: at } })
    return null
  }
  // Not the file we have: whoever has it looks as we do.
  if (sum && sum !== held.sum) return { at: null }
  await mkdir(dirname(abs), { recursive: true })
  for (const to of namesFrom(abs)) {
    const made = await giveName(held, to)
    // Never one that another document names too: two rows on one file, and a removal of one would take the other's paper (#1812).
    if (!made && (!isHeld(held, await fileAt(to)) || await isShared(orgId, doc?._id, to))) continue
    if (to !== abs && !(await names(toStored(to), at)) && made) await takeName(orgId, to, made)
    return null
  }
  return null
}

/** Whether another document than this one opens the file there. One in the archive of its year does not, though it names the place; an earlier version (`doc` is none) has no document's place. */
const isShared = async (orgId: string, doc: unknown, abs: string) => !!doc && !!(await DocFile.exists({ orgId, currentPath: toStored(abs), _id: { $ne: doc }, archived: { $ne: true } }))

/** Whether the file at `abs` is the one of a row with the checksum `sum`. */
async function isThere(orgId: string, doc: unknown, abs: string, sum: string | undefined, held: Held): Promise<boolean> {
  const there = await fileAt(abs)
  if (!there || !sum) return !!there
  if (isHeld(held, there)) return sum === held.sum && !(await isShared(orgId, doc, abs))
  // Equal bytes can be another document's file.
  return await sha256At(abs) === sum && (held.given.has(there.id) || !(await isAnothers(orgId, doc, abs)))
}

/** The rows of `File` of these bytes. An older one has no checksum. */
export const ofBytes = (sum: string) => ({ sha256: { $in: [sum, null] } }) as FilterQuery<IFile>

/** The rows of these bytes that name one of these paths. */
export async function rowsNaming(orgId: string, sum: string, paths: string[]): Promise<Rows[]> {
  const [docs, files] = await Promise.all([
    DocFile.find({ orgId, currentPath: { $in: paths }, currentChecksum: sum }, { fileId: 1 }).lean(),
    FileModel.find({ orgId, storagePath: { $in: paths }, ...ofBytes(sum) }, { _id: 1 }).lean(),
  ])
  const known = new Set(docs.map(d => String(d.fileId)))
  return [...docs.map(d => ({ doc: d._id, file: d.fileId })), ...files.filter(f => !known.has(String(f._id))).map(f => ({ file: f._id }))]
}

/**
 * Takes the name `abs` from the file `id`. ⚠ `settle` that file's rows afterwards: one can have come to name it meanwhile. The name goes to
 * one of our own first and is looked at there: between a look at a path and a removal another process can put its file in that place, whose
 * only name it would be. One that is not `id` gets its name back.
 */
export async function takeName(orgId: string, abs: string, id: string): Promise<void> {
  if ((await fileAt(abs))?.id !== id) return
  const path = ownName(dirname(abs))
  try { await renameOnceFree(abs, path) } catch (e) {
    if (codeOf(e) === 'ENOENT') return // another has taken it
    throw e
  }
  const got = (await fileAt(path))?.id
  // Two of one moment can both be told yes on Windows: the file goes with the later one.
  if (!got) return
  if (got === id) return rm(path, { force: true })
  const held: Held = { path, id: got, own: got, given: new Set(), sum: (await sha256At(path))! }
  for (const to of namesFrom(abs)) if (await nameToo(path, got, to) || (await fileAt(to))?.id === got) break
  try { for (const rows of await rowsNaming(orgId, held.sum, [toStored(abs)])) await settle(orgId, rows, held) } finally { await letGo(held) }
}

/**
 * Takes the name `abs` from the file we hold once its rows name another, and not while a row still names it there: another document can be
 * of the same bytes (#1812). One that came to name it meanwhile is looked at.
 */
export async function leaveName(orgId: string, abs: string, held: Held): Promise<void> {
  const named = () => rowsNaming(orgId, held.sum, [toStored(abs)])
  if (!(await named()).length) await takeName(orgId, abs, held.id)
  for (const rows of await named()) await settle(orgId, rows, held)
}

/**
 * Whether the name `abs` among the earlier versions is one too many: no row names it, and the file is a document's own under another name,
 * or is among the earlier versions already. ⚠ A file that no row names stays: it can be all there is of a paper.
 */
async function isNeedless(orgId: string, abs: string, held: Held): Promise<boolean> {
  if ((await rowsNaming(orgId, held.sum, [toStored(abs)])).length) return false
  const [docs, files] = await Promise.all([
    DocFile.find({ orgId, currentChecksum: held.sum, archived: { $ne: true } }, { currentPath: 1 }).lean(),
    FileModel.find({ orgId, sha256: held.sum }, { storagePath: 1 }).lean(),
  ])
  const versions = dirname(toStored(abs))
  for (const path of [...docs.map(d => d.currentPath), ...files.map(f => f.storagePath).filter(p => p.startsWith(`${versions}/`))]) {
    let there: string
    try { there = resolveStored(path, orgId) } catch { continue /* a path that is no place here opens nothing */ }
    if (isHeld(held, await fileAt(there))) return true
  }
  return false
}

/**
 * The rows of the file we hold that name `from` name `there`. ⚠ Until none is left, and none can come any more (#1812): a server that ends
 * once the name is taken away looks at no row again. A first upload has its place before its rows, and holds its file until they are
 * written: its name of its own is one more than ours. Waited for only while no row was found, and never long: its server can have ended.
 */
async function follow(orgId: string, held: Held, from: string, there: string): Promise<void> {
  let found = false
  for (let tries = 0; ; tries++) {
    // `from`, `there` and ours. ⚠ Asked before the rows are: who let go by then had written them.
    const alone = ((await fileAt(held.path))?.names ?? 1) <= 3
    const docs = await DocFile.updateMany({ orgId, currentPath: from, currentChecksum: held.sum }, { $set: { currentPath: there } })
    const files = await FileModel.updateMany({ orgId, storagePath: from, ...ofBytes(held.sum) }, { $set: { storagePath: there } })
    const moved = docs.matchedCount + files.matchedCount > 0
    found ||= moved
    if (!moved && (alone || found || tries === 40)) return
    if (!found) await Bun.sleep(5)
  }
}

/**
 * Moves the file at `abs` to `to`, or to the next name that is free, and the rows that name it: the second name, the rows, then the first
 * name goes, so that a server that ends in between leaves rows that open their papers. False when nothing is there.
 */
export async function setAside(orgId: string, abs: string, to: string): Promise<boolean> {
  const held = await hold(abs)
  if (!held) return false
  try {
    await mkdir(dirname(to), { recursive: true })
    let now = to
    for (now of namesFrom(to)) if (await giveName(held, now)) break
    const [from, there] = [toStored(abs), toStored(now)]
    await follow(orgId, held, from, there)
    await takeName(orgId, abs, held.id)
    for (const rows of await rowsNaming(orgId, held.sum, [from, there])) await settle(orgId, rows, held)
    if (await isNeedless(orgId, now, held)) {
      await takeName(orgId, now, held.id)
      for (const rows of await rowsNaming(orgId, held.sum, [there])) await settle(orgId, rows, held)
    }
    return true
  } finally { await letGo(held) }
}
