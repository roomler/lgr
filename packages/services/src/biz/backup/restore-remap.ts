import { mongoose } from 'db/connection'

/**
 * Rewrite one document onto the target org: its `_id`, its `orgId`, every reference to
 * another document in the same bundle, and the paths that embed the origin org's identity.
 *
 * ⚠ The reference rewrite is by VALUE, recursively, rather than by a list of known ref paths.
 * A hand-maintained list of "fields that hold an ObjectId" across 83 models is wrong the
 * first time a model gains a field: the same latent bug `tenantCollections()` exists to
 * avoid on the write side. Matching on the value means only ids that are actually in this
 * bundle are touched; a 24-hex string that is not one is left exactly as it was.
 *
 * `DocFile.currentPath` and `File.storagePath` are handled separately because they are PATHS,
 * not references: they start with the org's id (`<orgId>/docs/…`, or under `<UPLOAD_DIR>` in a
 * bundle an older release wrote), and would otherwise keep pointing into another tenant's
 * directory on the volume. The caller writes both in the stored form (`storedPaths`).
 *
 * #1729: run in the reading process, which alone holds the map: one of every row's id grows with the bundle.
 */
export function rewritten(doc: any, targetOrgId: string, originOrgId: string, idMap?: Map<string, any>): any {
  const rewrite = (value: any): any => {
    if (value === null || value === undefined) return value
    if (Array.isArray(value)) return value.map(rewrite)
    if (typeof value === 'string') {
      const mapped = idMap?.get(value)
      return mapped !== undefined ? mapped : value
    }
    if (typeof value === 'object') {
      const out: any = {}
      for (const [k, v] of Object.entries(value)) out[k] = rewrite(v)
      return out
    }
    return value
  }

  const out = rewrite(doc)
  out.orgId = new mongoose.Types.ObjectId(targetOrgId)
  for (const key of ['currentPath', 'storagePath', 'path', 'filePath']) {
    if (key === 'storagePath' && out.storageProvider && out.storageProvider !== 'local') continue // a provider's key
    if (typeof out[key] === 'string' && out[key].includes(originOrgId)) {
      out[key] = out[key].split(originOrgId).join(targetOrgId)
    }
  }
  return out
}
