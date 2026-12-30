import type { IRestoreRun } from 'db/models'
import type { FilesPlan } from './backup-restore.service.js'
import { restoreFilesSidecar, type FilesRestoreResult, type PapersIn } from './backup-files.service.js'

/** What the report of a restore has room for by name. */
const NAMED = 50

/**
 * What a restore says of its files. `incomplete` (#1812): they stopped half way, or their bundle was cut or did not read. The rows are the
 * backup's by then, and a document whose file did not come opens what was here before: the run never says that it is complete. `told`: what
 * the page says in its reader's language. `warnings`: what it still says in the server's own.
 */
export interface FilesBack {
  note: string
  incomplete: boolean
  told: Pick<IRestoreRun, 'filesCut' | 'filesLeft' | 'filesOwnName' | 'filesReplaced' | 'filesDamaged' | 'filesDamagedNames' | 'filesStopped'>
  warnings: string[]
}

/** FR-13.29: puts the files of a backup back and says what came. A files bundle that fails costs nobody the rows. */
export async function filesBack(orgId: string, files: FilesPlan, papers: PapersIn): Promise<FilesBack> {
  // A sidecar that is missing and one that is there but will not read back are different problems.
  if (!files.path) return { note: '', incomplete: false, told: {}, warnings: ['this bundle has no files sidecar — the document rows were restored without their files'] }
  try {
    if (files.problem) throw files.problem
    const fr = await restoreFilesSidecar(files.path, String(orgId), { onlyMissing: files.onlyMissing, roomAsked: true, replaces: new Set(files.replaced?.map(f => f.abs)), papers })
    return { note: `${fr.written} files restored`, incomplete: fr.cut, told: { ...(fr.cut && { filesCut: fr.written }), ...toldOf(fr) }, warnings: warningsOf(fr) }
  } catch (e: any) {
    const soFar: FilesRestoreResult | undefined = e?.filesSoFar
    const done = soFar?.done ?? 0
    return {
      note: soFar ? `${soFar.written} files restored` : '',
      incomplete: true,
      told: { filesStopped: { done, ...(files.files !== undefined && { of: files.files }) }, ...(soFar && toldOf(soFar)) },
      warnings: [...(soFar ? warningsOf(soFar) : []), `the files sidecar did not read back (${e?.message || e}) — some or all of the files were not restored`],
    }
  }
}

const toldOf = (fr: FilesRestoreResult): FilesBack['told'] => ({
  ...(fr.left && { filesLeft: fr.left }),
  ...(fr.ownName && { filesOwnName: fr.ownName }),
  ...(fr.replaced && { filesReplaced: fr.replaced }),
  ...(fr.damagedLeft.length && { filesDamaged: fr.damagedLeft.length, filesDamagedNames: fr.damagedLeft.slice(0, NAMED) }),
})

function warningsOf(fr: FilesRestoreResult): string[] {
  const left = new Set(fr.damagedLeft)
  const written = fr.checksumFailures.filter(path => !left.has(path))
  return [
    ...(written.length ? [`${written.length} restored files failed their checksum: ${written.slice(0, 10).join(', ')}`] : []),
    ...(fr.refused.length ? [`${fr.refused.length} entries in the files sidecar named a path outside this org and were refused`] : []),
    ...(fr.blocked.length ? [`${fr.blocked.length} files did not come, because a folder stands where they belong: ${fr.blocked.slice(0, 10).join(', ')}`] : []),
    // The line a cut went through is one of them, and the cut is said already.
    ...(fr.unreadable && !fr.cut ? [`${fr.unreadable} entries in the files sidecar could not be read, and their files were not restored`] : []),
  ]
}
