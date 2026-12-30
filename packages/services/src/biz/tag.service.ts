import { getRepos } from '../context.js'
import { isDuplicate } from './duplicate-words.js'

/**
 * Upsert tags for a given entity type.
 * Uses batch lookup (findMany with $in) to minimize DB queries.
 *
 * #1832: the record that carries them is saved already, so a tag that is there by now (named twice, or made by another save
 * at the same moment) is no refusal. Nor is an empty one, which is none.
 */
export async function upsertTags(orgId: string, type: string, given?: string[]): Promise<void> {
  const tags = given?.filter(v => v)
  if (!tags?.length) return
  const r = getRepos()
  const existing = await r.tags.findMany({ orgId, type, value: { $in: tags } } as any)
  const existingValues = new Set(existing.map((t: any) => t.value))
  const newTags = [...new Set(tags)].filter(v => !existingValues.has(v))
  for (const value of newTags) {
    try {
      await r.tags.create({ orgId, type, value } as any)
    } catch (e) {
      if (!isDuplicate(e)) throw e
    }
  }
}
