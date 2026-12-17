/**
 * #1341: what `GET /org/:orgId/tags` lists beyond the tag vocabulary: the price tags (read from the articles' prices,
 * which have no vocabulary of their own) and the tags the articles or contacts carry, with how many carry each (the tag
 * dialog's list).
 * Reads only.
 */

import { escapeSearchRegex } from 'config/search-text'
import { Contact, Product } from 'db/models'

/** #1341: the pseudo-type of `GET /tags` that lists the price tags (read from the articles' prices). */
export const PRICE_TAG_TYPE = 'price'

const oid = (v: string) => new Product.base.Types.ObjectId(v)

/** The price tags of an org's articles, each with how many articles carry it, A to Z; `search` narrows by the word. */
export async function priceTagsOf(orgId: string, search: string | undefined): Promise<{ value: string; count: number }[]> {
  const rows: { _id: string; count: number }[] = await Product.aggregate([
    { $match: { orgId: oid(orgId), $or: [{ 'priceTiers.tags.0': { $exists: true } }, { 'tagPrices.0': { $exists: true } }] } },
    {
      $project: {
        tags: {
          $setUnion: [
            { $reduce: { input: { $ifNull: ['$priceTiers', []] }, initialValue: [], in: { $setUnion: ['$$value', { $ifNull: ['$$this.tags', []] }] } } },
            { $map: { input: { $ifNull: ['$tagPrices', []] }, as: 'p', in: '$$p.tag' } },
          ],
        },
      },
    },
    { $unwind: '$tags' },
    { $match: { tags: { $type: 'string', $ne: '', ...(search ? { $regex: escapeSearchRegex(search), $options: 'i' } : {}) } } },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
    { $limit: 2000 },
  ]).exec()
  return rows.map(r => ({ value: r._id, count: r.count }))
}

/**
 * The tags the org's articles (`product`) or contacts (`contact`) carry, each with how many carry it, A to Z, joined
 * with the vocabulary's (`vocabulary`, count 0 when nothing carries it). An article's tags never enter the vocabulary
 * on save (only a contact's do, `upsertTags`), so the vocabulary alone would miss them.
 */
export async function usedTagsOf(
  type: 'product' | 'contact',
  orgId: string,
  vocabulary: readonly string[],
  search: string | undefined,
): Promise<{ value: string; count: number }[]> {
  const Model: any = type === 'product' ? Product : Contact
  const rows: { _id: string; count: number }[] = await Model.aggregate([
    { $match: { orgId: oid(orgId), 'tags.0': { $exists: true } } },
    { $unwind: '$tags' },
    { $match: { tags: { $type: 'string', $ne: '', ...(search ? { $regex: escapeSearchRegex(search), $options: 'i' } : {}) } } },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
    { $limit: 5000 },
  ]).exec()
  const counts = new Map(rows.map(r => [r._id, r.count]))
  for (const v of vocabulary) if (!counts.has(v)) counts.set(v, 0)
  return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => a.value.localeCompare(b.value, 'bg'))
}
