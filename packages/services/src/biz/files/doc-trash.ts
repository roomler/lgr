/**
 * What a removal does with a document's file (#1812): its own file, known by the document and its checksum, goes to `docs/_deleted/<docDate>/`,
 * whatever lies at its path by then. A removal begins with the voiding of what was booked, which can take long: another paper of that
 * name can have come to the path since, the document can have been read into another day, or a newer version of it can have come.
 *
 * Nothing is unlinked: a removal that turns out to be wrong is recovered from there, by the row of its upload.
 */
import { extname } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { DocFile, File as FileModel } from 'db/models'
import { logger } from '../../logger/logger.js'
import { isHeldForAMoment } from '../backup/whole-file.js'
import { docsRoot, versionBase } from './doc-store.service.js'
import { namesFrom } from './place-file.js'
import { containedJoin, safeFileName } from './safe-path.js'
import { giveName, hold, leaveName, letGo, ofBytes, settle, takeName, type Held } from './settle-file.js'
import { resolveStored, toStored } from './stored-path.js'

/** The document as it was when its removal began: once it was claimed. */
export interface RemovedDocument { _id: unknown; docDate: string; originalName: string; currentChecksum: string }

export interface Removal {
  /** Where its file lies now, or null: it was not there, or what lies at its path is not its own and stays. */
  trashed: string | null
  /** A newer version of it came meanwhile, and stays as a document that has booked nothing. */
  newer: boolean
}

/** What a document says of its bookings, which a removal takes back. */
const OF_ITS_BOOKINGS = {
  committedTarget: 1, committedIds: 1, handIds: 1, handApart: 1, committedContactId: 1, markers: 1, committedChecksum: 1, committedVersion: 1,
  supersededBy: 1, createdProductIds: 1, claimedUntil: 1,
}

/**
 * Removes the document and puts its file into the trash. ⚠ In this order: the name in the trash, the row, the row of its upload, and only
 * then the name it had. So a server that ends in between leaves either a document that opens its paper, or none.
 */
export async function removeDocument(orgId: string, doc: RemovedDocument): Promise<Removal> {
  // ⚠ Only the version that was to go: its row can be of newer bytes by now.
  const own = { orgId, _id: doc._id, currentChecksum: doc.currentChecksum }
  for (let tries = 0; ; tries++) {
    const row = await DocFile.findOne(own, { currentPath: 1 }).lean()
    if (!row) break
    let held: Held | null = null
    try {
      held = await hold(resolveStored(row.currentPath, orgId))
      if (held && held.sum !== doc.currentChecksum) { await letGo(held); held = null }
      // For a moment it can be so, while an upload or a reading is at work.
      if (!held && tries < 5) { await Bun.sleep(5 * tries); continue }
      const trash = held && await nameInTrash(orgId, doc, held)
      const gone = await DocFile.findOneAndDelete(own, { projection: { currentPath: 1, fileId: 1 } }).lean()
      if (!gone) {
        if (held && trash) await takeName(orgId, trash.path, trash.id)
        break
      }
      if (held && trash) await leavePlace(orgId, gone, held, trash.path).catch(e => said(orgId, doc, e))
      return { trashed: trash ? trash.path : null, newer: false }
    } catch (e) {
      if (isHeldForAMoment(e) && tries < 8) { await Bun.sleep(20 * tries); continue }
      said(orgId, doc, e)
      return { trashed: null, newer: !(await DocFile.findOneAndDelete(own, { projection: { _id: 1 } }).lean()) && await staysAsNew(orgId, doc._id) }
    } finally { if (held) await letGo(held) }
  }
  return { trashed: null, newer: await staysAsNew(orgId, doc._id) }
}

const said = (orgId: string, doc: RemovedDocument, e: unknown) => logger.warn({ orgId, docFileId: String(doc._id), err: (e as Error)?.message }, 'the file of a removed document could not be put into the trash whole')

/** Gives the file a name in the trash that no other has: two of one name can be removed at the same moment. */
async function nameInTrash(orgId: string, doc: RemovedDocument, held: Held): Promise<{ path: string; id: string }> {
  const dir = containedJoin(docsRoot(orgId), '_deleted', String(doc.docDate))
  await mkdir(dir, { recursive: true })
  const name = safeFileName(doc.originalName)
  const first = containedJoin(dir, `${versionBase(name)}_${new Date().toISOString().replace(/[:.]/g, '-')}${extname(name)}`)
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

/** A newer version came while what the older one had booked was taken back: it is as if it had come after the removal. False when there is none. */
async function staysAsNew(orgId: string, id: unknown): Promise<boolean> {
  return !!(await DocFile.updateOne({ orgId, _id: id }, { $unset: OF_ITS_BOOKINGS })).matchedCount
}
