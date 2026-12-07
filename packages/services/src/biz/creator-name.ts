import { User } from 'db/models'
import { personName } from 'config/document-signers'

/**
 * The names of the people who made documents, as they stand NOW (owner, 2026-12-07): a document prints and shows its
 * creator (`createdBy`) by their current first and last name, read when it is printed or opened, so a renamed
 * person's old documents carry the new name (`config/document-signers`).
 *
 * Only members of `orgId` are read: a document names people of its own org (S-35), and an id that names nobody
 * there (a person removed, an id from elsewhere) names nobody on the page either.
 */

const OBJECT_ID = /^[0-9a-f]{24}$/i

/** An id as text, whether it came as an ObjectId, a populated document or a string. */
export function idText(v: unknown): string {
  if (v === undefined || v === null) return ''
  const nested = typeof v === 'object' && '_id' in v ? (v as { _id?: unknown })._id : undefined
  return String(nested ?? v)
}

/** Each id's person, by name; an id that names no member of the org is left out. */
export async function personNames(orgId: string, ids: unknown[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.map(idText).filter(id => OBJECT_ID.test(id)))]
  if (!wanted.length) return new Map()
  const rows = await User.find({ orgId, _id: { $in: wanted } }, { firstName: 1, lastName: 1 })
    .lean<{ _id: unknown; firstName?: string; lastName?: string }[]>()
    .exec()
  return new Map(rows.map(u => [String(u._id), personName(u)] as [string, string]).filter(([, name]) => name))
}

/** One person's name, or '' when the id names no member of the org. */
export async function personNameOf(orgId: string, id: unknown): Promise<string> {
  const key = idText(id)
  return (await personNames(orgId, [key])).get(key) ?? ''
}
