/**
 * What a removal does with a document's file (#1812): its own file, known by the document and its checksum, goes to `docs/_deleted/<docDate>/`,
 * whatever lies at its path by then. A removal begins with the voiding of what was booked, which can take long: another paper of that
 * name can have come to the path since, the document can have been read into another day, or a newer version of it can have come.
 *
 * Nothing is unlinked: a removal that turns out to be wrong is recovered from there, by the row of its upload.
 */
import { dirname, extname } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { DocFile, File as FileModel } from 'db/models'
import { logger } from '../../logger/logger.js'
import { isHeldForAMoment } from '../backup/whole-file.js'
import { docsRoot, versionBase } from './doc-store.service.js'
import { fileAt, namesFrom } from './place-file.js'
import { containedJoin, safeFileName } from './safe-path.js'
import { giveName, hold, leaveName, letGo, ofBytes, settle, sha256At, takeName, type Held } from './settle-file.js'
import { resolveStored, toStored } from './stored-path.js'

/** The document as it was when its removal began: once it was claimed. */
export interface RemovedDocument { _id: unknown; docDate: string; originalName: string; currentChecksum: string; committedIds?: unknown[] }

export interface Removal {
  /** Where its file lies now, or null: it was not there, or what lies at its path is not its own and stays. */
  trashed: string | null
  /** A newer version of it came meanwhile, and stays: as a document that has booked nothing, or with what still stands (#1818). */
  newer: boolean
  /** #1818: what is in the trash is what lay there in its place, and not the bytes it had. */
  damaged?: boolean
}

/** What a document says of its bookings, which a removal takes back. */
const OF_ITS_BOOKINGS = {
  committedTarget: 1, committedIds: 1, handIds: 1, handApart: 1, committedContactId: 1, markers: 1, committedChecksum: 1, committedVersion: 1,
  supersededBy: 1, createdProductIds: 1, claimedUntil: 1,
}

/**
 * Removes the document and puts its file into the trash. ⚠ In this order: the name in the trash, the row, the row of its upload, and only
 * then the name it had. So a server that ends in between leaves either a document that opens its paper, or none.
 *
 * `standing`: the ids of what it booked that the removal did not take back.
 */
export async function removeDocument(orgId: string, doc: RemovedDocument, standing: string[] = []): Promise<Removal> {
  // ⚠ Only the version that was to go: its row can be of newer bytes by now.
  const own = { orgId, _id: doc._id, currentChecksum: doc.currentChecksum }
  for (let tries = 0; ; tries++) {
    const row = await DocFile.findOne(own, { currentPath: 1 }).lean()
    if (!row) break
    let held: Held | null = null
    try {
      held = await hold(resolveStored(row.currentPath, orgId))
      const damaged = !!held && held.sum !== doc.currentChecksum
      // For a moment it can be so, while an upload or a reading is at work.
      if ((!held || damaged) && tries < 5) { await Bun.sleep(5 * tries); continue }
      if (held && damaged && !await isNobodyElses(orgId, row.currentPath, doc._id, held)) { await letGo(held); held = null }
      const trash = held && await nameInTrash(orgId, doc, held)
      const gone = await DocFile.findOneAndDelete(own, { projection: { currentPath: 1, fileId: 1 } }).lean()
      if (!gone) {
        if (held && trash) await takeName(orgId, trash.path, trash.id)
        break
      }
      await (held && trash && !damaged ? leavePlace(orgId, gone, held, trash.path) : leaveUnread(orgId, doc, gone, held, trash)).catch(e => said(orgId, doc, e))
      return { trashed: trash ? trash.path : null, newer: false, ...(trash && damaged ? { damaged } : {}) }
    } catch (e) {
      if (isHeldForAMoment(e) && tries < 8) { await Bun.sleep(20 * tries); continue }
      said(orgId, doc, e)
      return { trashed: null, newer: !(await DocFile.findOneAndDelete(own, { projection: { _id: 1 } }).lean()) && await staysAsNew(orgId, doc, standing) }
    } finally { if (held) await letGo(held) }
  }
  return { trashed: null, newer: await staysAsNew(orgId, doc, standing) }
}

const said = (orgId: string, doc: RemovedDocument, e: unknown) => logger.warn({ orgId, docFileId: String(doc._id), err: (e as Error)?.message }, 'the file of a removed document could not be put into the trash whole')

/** Where the file of a document goes that is removed at this moment. */
function trashPath(orgId: string, doc: RemovedDocument): string {
  const name = safeFileName(doc.originalName)
  return containedJoin(docsRoot(orgId), '_deleted', String(doc.docDate), `${versionBase(name)}_${new Date().toISOString().replace(/[:.]/g, '-')}${extname(name)}`)
}

/** Gives the file a name in the trash that no other has: two of one name can be removed at the same moment. */
async function nameInTrash(orgId: string, doc: RemovedDocument, held: Held): Promise<{ path: string; id: string }> {
  const first = trashPath(orgId, doc)
  await mkdir(dirname(first), { recursive: true })
  for (const path of namesFrom(first)) {
    const id = await giveName(held, path)
    if (id) return { path, id }
  }
  throw new Error('no name is free') // never: the names do not end
}

/** The row of its upload follows the file into the trash, and the file leaves the place it had, unless another document names it there. */
async function leavePlace(orgId: string, gone: { currentPath: string; fileId?: unknown }, held: Held, trash: string): Promise<void> {
  const abs = resolveStored(gone.currentPath, orgId)
  if (gone.fileId) await FileModel.updateOne({ orgId, _id: gone.fileId, ...ofBytes(held.sum) }, { $set: { storagePath: toStored(trash) } })
  await leaveName(orgId, abs, held)
  if (gone.fileId) await settle(orgId, { file: gone.fileId }, held)
}

/**
 * #1818: what lies in the place of a document and is not its bytes is that document's file, damaged: no other row names the place, and nobody
 * holds the file, as an upload does that has its place and no row yet (`follow`). ⚠ Else it is another paper, and stays.
 */
async function isNobodyElses(orgId: string, stored: string, id: unknown, held: Held): Promise<boolean> {
  if (((await fileAt(held.path))?.names ?? 1) > 2) return false
  const doc = await DocFile.findOne({ orgId, _id: id }, { fileId: 1 }).lean()
  return !await DocFile.exists({ orgId, currentPath: stored, _id: { $ne: id } }) && !await FileModel.exists({ orgId, storagePath: stored, _id: { $ne: doc?.fileId } })
}

/**
 * #1818: the file of the document was missing or damaged. ⚠ The row of its upload leaves the place all the same: the next paper of that name
 * comes there, and the row would open it. It names what lay there, in the trash, or a place in the trash where nothing is.
 */
async function leaveUnread(orgId: string, doc: RemovedDocument, gone: { currentPath: string; fileId?: unknown }, held: Held | null, trash: { path: string } | null): Promise<void> {
  const upload = gone.fileId ? await FileModel.findOne({ orgId, _id: gone.fileId }, { storagePath: 1, sha256: 1 }).lean() : null
  // One that opens its own paper elsewhere stays.
  if (upload && !(upload.sha256 && await sha256At(resolveStored(upload.storagePath, orgId)) === upload.sha256)) {
    await FileModel.updateOne({ orgId, _id: upload._id, storagePath: upload.storagePath }, { $set: { storagePath: toStored(trash?.path ?? trashPath(orgId, doc)) } })
  }
  if (held && trash) await leaveName(orgId, resolveStored(gone.currentPath, orgId), held)
}

/**
 * A newer version came while the older one was removed. What the older one had booked was taken back: it is as if it had come after the
 * removal. What was not (#1818) is still this document's, as with any newer version, and is compared with it. False when there is none.
 */
async function staysAsNew(orgId: string, doc: RemovedDocument, standing: string[]): Promise<boolean> {
  const still = (doc.committedIds ?? []).filter(id => standing.includes(String(id)))
  return !!(await DocFile.updateOne({ orgId, _id: doc._id }, standing.length ? { $set: { committedIds: still }, $unset: { claimedUntil: 1 } } : { $unset: OF_ITS_BOOKINGS })).matchedCount
}
