import type { Hash } from 'node:crypto'
import type { BackupBundleManifest, BackupVerifyResult } from './backup-bundle.types.js'

/** What a bundle's sections, as they were read, do not have in common with its manifest. The hashes are spent by it. */
export function manifestProblems(manifest: BackupBundleManifest, seen: ReadonlyMap<string, { count: number; hash: Hash }>): { problems: string[]; collections: BackupVerifyResult['collections'] } {
  const problems: string[] = []
  const collections = manifest.collections.map(c => {
    const got = seen.get(c.name)
    if (!got) {
      problems.push(`${c.name}: declared in the manifest but absent from the bundle`)
      return { name: c.name, expected: c.count, found: 0, shaOk: false }
    }
    const shaOk = got.hash.digest('hex') === c.sha256
    if (got.count !== c.count) problems.push(`${c.name}: manifest says ${c.count}, bundle holds ${got.count}`)
    if (!shaOk) problems.push(`${c.name}: section sha256 mismatch`)
    return { name: c.name, expected: c.count, found: got.count, shaOk }
  })

  for (const name of seen.keys()) {
    if (!manifest.collections.some(c => c.name === name)) {
      problems.push(`${name}: present in the bundle but absent from the manifest`)
    }
  }
  return { problems, collections }
}
