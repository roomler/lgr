import type { Migration } from '../types.js'
import { searchFieldUpdate, staleSearchField, type SearchFieldConfig } from 'db/plugins/search-field'

/**
 * Owner, 2026-12-08: typed text no longer finds an article by its CATEGORY. A screen's category filter chooses the
 * category; a word of a category's name no longer brings every article filed under it, whatever the article is called.
 *
 * The product search reads `searchLower` (FR-30.11), whose fifth part was the category's mirror. From this release the
 * lowered-fields plugin builds the field without it (`product.model.ts`); this rewrites the articles written before,
 * from their stored mirrors, in the database. Until it has run, such an article still holds its category in the field
 * and is still found by it, exactly as before: nothing breaks, the old habit only lasts a little longer there.
 *
 * Writes only an article whose field is not what these parts say, so a second run changes nothing. Scoped by
 * `orgFilter`. The config is frozen with the file: the parts as this release declares them, with the code's optional
 * part and the tariff code's `fromStart` one (0018's config names neither; run again, it would put the category back
 * and cut both off).
 *
 * Rollback: the previous release reads the field as it finds it, so an article this rewrote is found by everything but
 * its category until that release writes it again. Not a contract step: it drops nothing.
 */
export const PRODUCT_SEARCH_FIELD_WITHOUT_CATEGORY: SearchFieldConfig = {
  field: 'searchLower',
  parts: ['nameLower', 'skuLower', 'barcodeLower', 'descriptionLower'],
  optional: ['codeLower'],
  fromStart: ['tariffCodeLower'],
}

export const productSearchWithoutCategory: Migration = {
  id: '0028-product-search-without-category',
  description: 'Rebuild Product.searchLower without the category, which typed text no longer matches (owner, 2026-12-08)',
  /** Per org, how many articles the run would rewrite: the same selector as `up`, counted. */
  async preview({ db, orgFilter }) {
    const perOrg: { _id: unknown; n: number }[] = await db.collection('products')
      .aggregate([{ $match: staleSearchField(PRODUCT_SEARCH_FIELD_WITHOUT_CATEGORY, orgFilter) }, { $group: { _id: '$orgId', n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }])
      .toArray()
    if (!perOrg.length) return ['nothing to change']
    const orgs: { _id: unknown; slug?: string }[] = await db.collection('orgs').find({ _id: { $in: perOrg.map((o) => o._id) } }, { projection: { slug: 1 } }).toArray()
    const slug = new Map(orgs.map((o) => [String(o._id), o.slug]))
    return perOrg.map((o) => `products of ${slug.get(String(o._id)) ?? String(o._id)}: ${o.n} article(s) to rebuild without the category`)
  },
  async up({ db, log, orgFilter }) {
    const cfg = PRODUCT_SEARCH_FIELD_WITHOUT_CATEGORY
    const res = await db.collection('products').updateMany(staleSearchField(cfg, orgFilter), searchFieldUpdate(cfg))
    log(`products: the search field rebuilt without the category on ${res.modifiedCount} article(s)`)
  },
}
