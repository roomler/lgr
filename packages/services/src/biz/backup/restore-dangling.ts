import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { ArchiveUnit, DocFile } from 'db/models'
import { orgDocsDir, papersOnce, type PapersIn } from './backup-files.service.js'
import { shaOf } from './whole-file.js'
import { resolveStored } from '../files/stored-path.js'

/** How many dangling paths are listed on the report before it stops naming them (FR-13.37). */
const DANGLING_SAMPLE = 50

/**
 * FR-13.37 — `DocFile` rows whose bytes are not on the PV.
 *
 * A data-only restore reinstates the document index and not one document. Counting this is
 * the difference between an operator who knows the PDFs are still missing and one who finds
 * out when a customer asks for an invoice.
 *
 * #1812: a document in the archive of its year has its file when that archive holds it whole, or it lies loose where its row says. ⚠ Its own,
 * by its checksum: the name was free while the paper was in the archive, and another may have it.
 */
export async function countDangling(orgId: string, papers: PapersIn = papersOnce()): Promise<{ count: number; sample: string[] }> {
  /** The archives of years, and where each one is. */
  const units = new Map<string, string>()
  for (const u of await ArchiveUnit.find({ orgId, path: { $type: 'string' } }, { path: 1 }).lean().exec()) {
    try {
      units.set(String(u._id), resolveStored(u.path!, orgId))
    } catch { /* its row names no place of this organisation */ }
  }
  const root = resolve(orgDocsDir(orgId))
  let count = 0
  const sample: string[] = []

  const cursor = DocFile.find({ orgId }, { currentPath: 1, originalName: 1, docDate: 1, archived: 1, archiveRef: 1, currentChecksum: 1 }).lean().cursor()
  for await (const doc of cursor) {
    const p = doc.currentPath
    if (!p) continue
    const unit = doc.archived ? units.get(String(doc.archiveRef)) : undefined
    if (unit && (await papers(unit)).has(doc.currentChecksum)) continue
    // Only the org's own tree is checked; a path pointing anywhere else is dangling by
    // definition here, and saying so is more useful than following it. Either form of stored
    // path (FR-20.24); one that resolves nowhere is dangling too.
    let abs: string
    try { abs = resolve(resolveStored(String(p), orgId)) } catch { abs = '' }
    const inside = abs === root || abs.startsWith(root + sep)
    let exists = false
    if (inside) {
      try { await stat(abs); exists = !doc.archived || (await shaOf(abs)) === doc.currentChecksum } catch { exists = false }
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
