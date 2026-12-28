import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { bundleDir } from './backup-bundle.service.js'
import { resolveSource, type RestoreSourceRef } from './backup-restore.service.js'
import { madeHere } from './restore-bounds.js'

/**
 * Whether `src` names a bundle this server wrote: a backup run's, or a restore's safety copy. Asked of the file it
 * resolves to, never of the `type` the caller chose: where it lies (what was uploaded, and what came with a move, is
 * someone else's file), and that its bytes are ones this server recorded when it wrote a bundle (`madeHere`).
 *
 * SERVER-ONLY. Throws where `src` names no file of this org, as `resolveSource` does.
 */
export async function isOwnBundle(orgId: string, src: RestoreSourceRef): Promise<boolean> {
  const { absolutePath } = await resolveSource(orgId, src)
  const folder = relative(resolve(bundleDir(orgId)), resolve(absolutePath)).split(sep).slice(0, -1).join('/')
  if (folder !== '' && folder !== 'safety') return false
  const hash = createHash('sha256')
  for await (const piece of createReadStream(absolutePath)) hash.update(piece as Buffer)
  return madeHere(hash.digest('hex'))
}
