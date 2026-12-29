import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { ArchiveUnit, DocFile } from 'db/models'
import { orgDocsDir } from './backup-files.service.js'
import { resolveStored } from '../files/stored-path.js'

/** How many dangling paths are listed on the report before it stops naming them (FR-13.37). */
const DANGLING_SAMPLE = 50

/**
 * FR-13.37 — `DocFile` rows whose bytes are not on the PV.
 *
 * A data-only restore reinstates the document index and not one document. Counting this is
 * the difference between an operator who knows the PDFs are still missing and one who finds
 * out when a customer asks for an invoice.
 */
export async function countDangling(orgId: string): Promise<{ count: number; sample: string[] }> {
  /** The archives of years that are here: a document in one has its file (#1804). */
  const units = new Set<string>()
  for (const u of await ArchiveUnit.find({ orgId, path: { $type: 'string' } }, { path: 1 }).lean().exec()) {
    try {
      await stat(resolveStored(u.path!, orgId))
      units.add(String(u._id))
    } catch { /* it is not here, or its row names no place of this organisation */ }
  }
  const root = resolve(orgDocsDir(orgId))
  let count = 0
  const sample: string[] = []

  const cursor = DocFile.find({ orgId }, { currentPath: 1, originalName: 1, docDate: 1, archived: 1, archiveRef: 1 }).lean().cursor()
  for await (const doc of cursor) {
    const p = doc.currentPath
    if (!p || (doc.archived && units.has(String(doc.archiveRef)))) continue
    // Only the org's own tree is checked; a path pointing anywhere else is dangling by
    // definition here, and saying so is more useful than following it. Either form of stored
    // path (FR-20.24); one that resolves nowhere is dangling too.
    let abs: string
    try { abs = resolve(resolveStored(String(p), orgId)) } catch { abs = '' }
    const inside = abs === root || abs.startsWith(root + sep)
    let exists = false
    if (inside) {
      try { await stat(abs); exists = true } catch { exists = false }
    }
    if (!exists) {
      count++
      if (sample.length < DANGLING_SAMPLE) {
        sample.push(`${doc.docDate || ''}/${doc.originalName || abs}`)
      }
    }
  }
  return { count, sample }
}
