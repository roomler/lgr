/**
 * The product SKU series (owner, 2026-12-09: "make Product SKU auto-incrementable like INV-3000102212, with sequence
 * prefix configuration").
 *
 * An article created without a SKU gets the next one of its org's series, `<prefix>-<number>`, no year: the product
 * form and its route, the inline "+ new product" of a document line (`quick-product.service`) and the import's new
 * articles (`doc-import/persist-movement#createMissingProducts`) all draw from this ONE counter, the registry's
 * `product` row (`PRODUCT_SKU`), counted on its year-0 row with the same atomic `$inc` as every number here.
 *
 * - **Seeded once, lazily.** The first draw raises the counter to the highest number the org's SKUs already carry under
 *   the series' prefix, read as a NUMBER (`PZ-1000` is above `PZ-999`, which sorts above it as text), so an org with
 *   tens of thousands of articles goes on after them. The width of that SKU's number becomes the series' (`padLength`;
 *   five when the org has none), and its presence marks the counter as seeded.
 * - **The prefix** is the org's override on the sequences page (the year-0 row's `displayPrefix`, the mechanism of
 *   every series). Until it sets one, the series takes the prefix MOST of the org's SKUs carry, so one test leftover
 *   or one code typed by hand never decides it, and an org with no such SKU its slug (`ACMECORP`), as the import named
 *   its new articles before the series. The first draw writes the prefix it took onto the row, so the series never
 *   changes prefix unless someone changes it. A prefix set on the page applies to the SKUs drawn from then on, and the
 *   number goes on, as a document series' does: set before the first SKU or after, `PZ-00012` is followed by `ART-00013`.
 * - **A SKU taken anyway** (typed by hand ahead of the counter, or by a script) is skipped: the draw moves on to the
 *   first free number after it. A create is never refused for it (`createWithNextSku`).
 *
 * The cost: before the first draw, a look (`skuSeries`, the form's hint, the sequences page) and the seeding read the
 * org's SKUs once each, off the `{orgId, sku}` index alone (no article is fetched). From the first draw on, a look is
 * one read of the counter's row and one of up to SKIP_WINDOW SKUs, and a draw adds the `$inc`.
 */
import { mongoose } from 'db/connection'
import { Org, Product, Sequence } from 'db/models'
import { logger } from '../logger/logger.js'
import { ensureSequenceAtLeast } from './sequence.service.js'
import { sequenceDefFor } from './sequence-registry.js'

const SERIES = sequenceDefFor('product', 'issued')!
/** The counter key of the series, where its override and its count are kept (`Sequence` year 0). */
export const PRODUCT_SKU_KEY = SERIES.prefix
/** Digits of the running number when the org's SKUs say nothing about it. */
export const DEFAULT_SKU_PAD = 5
/** How many numbers a read looks at when the next one is taken. */
const SKIP_WINDOW = 32
/** A create that meets its SKU taken after all (typed between the look and the write) draws again, so many times. */
const MAX_ATTEMPTS = 5
/**
 * `<prefix>-<number>`: the shape of a series' SKU, ten digits at most. A longer run (a pasted timestamp, a barcode) is
 * no running number: read as one, it would seed the series past a trillion.
 */
const SHAPE = /^(.+)-(\d{1,10})$/
const DIGITS = /^\d{1,10}$/

/** Where the series stands. */
export interface SkuSeries {
  /** The prefix the next SKU is written with. */
  prefix: string
  /** Digits of its running number. */
  pad: number
  /** The last number drawn; before the first draw, the highest one the org's SKUs carry under the prefix. */
  last: number
}

export interface NextSku {
  /** The SKU the next article created without one gets. */
  next: string
  prefix: string
  pad: number
  /** Where the counter stands (`SkuSeries.last`). */
  counter: number
}

interface SeriesRow {
  lastNumber?: number
  displayPrefix?: string
  padLength?: number
}

/** `PZ`, 13, 5 → `PZ-00013`. */
export function formatSku(prefix: string, n: number, pad: number): string {
  return `${prefix}-${String(n).padStart(pad, '0')}`
}

const oidOf = (orgId: string) => new mongoose.Types.ObjectId(String(orgId))

async function seriesRow(orgId: string): Promise<SeriesRow | null> {
  return Sequence.findOne({ orgId, prefix: PRODUCT_SKU_KEY, year: 0 }, { lastNumber: 1, displayPrefix: 1, padLength: 1 })
    .lean<SeriesRow>().exec()
}

/**
 * The org's SKUs, read off the `{orgId, sku}` index alone: the query asks for the SKU and nothing else, so no article
 * is fetched (a shop's 27 000 SKUs are some 30 bytes each).
 */
async function scanSkus(orgId: string): Promise<string[]> {
  const rows = await Product.find({ orgId: oidOf(orgId) }, { _id: 0, sku: 1 })
    .hint({ orgId: 1, sku: 1 }).lean<Array<{ sku?: string }>>().exec()
  return rows.map(r => String(r.sku ?? ''))
}

/** The highest number of `prefix`'s SKUs, as a number, and the width it is written in. */
function highestUnder(prefix: string, skus: string[]): { max: number; width: number } | null {
  let top: { max: number; width: number } | null = null
  for (const sku of skus) {
    const digits = sku.slice(prefix.length + 1)
    if (!sku.startsWith(`${prefix}-`) || !DIGITS.test(digits)) continue
    const n = Number(digits)
    if (!top || n > top.max) top = { max: n, width: digits.length }
  }
  return top
}

/** The prefix most of the org's SKUs carry (a tie: the one numbered higher, then the first by name), with its top. */
function commonestPrefix(skus: string[]): { prefix: string; max: number; width: number } | null {
  const byPrefix = new Map<string, { count: number; max: number; width: number }>()
  for (const sku of skus) {
    const m = SHAPE.exec(sku)
    if (!m) continue
    const n = Number(m[2])
    const s = byPrefix.get(m[1]) ?? { count: 0, max: -1, width: DEFAULT_SKU_PAD }
    s.count++
    if (n > s.max) Object.assign(s, { max: n, width: m[2].length })
    byPrefix.set(m[1], s)
  }
  const [best] = [...byPrefix].sort(([pa, a], [pb, b]) => b.count - a.count || b.max - a.max || (pa < pb ? -1 : 1))
  return best ? { prefix: best[0], max: best[1].max, width: best[1].width } : null
}

/** An org with no SKU of the shape: its slug (`acme-corp` → `ACMECORP`), as the import named new articles before. */
async function slugPrefix(orgId: string): Promise<string> {
  const org = await Org.findById(orgId, { slug: 1 }).lean<{ slug?: string }>().exec()
  return String(org?.slug ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '') || SERIES.defaultDisplay
}

/**
 * What the counter is seeded from: the prefix (configured, or the one most of the org's SKUs carry), the highest number
 * and its width. The number goes on whatever the prefix: one set before the first SKU writes the SKUs differently, it
 * does not start the count again (a second `00001` reads as a new catalog, and a switch back to the old prefix would
 * then walk its whole range). A configured prefix whose own SKUs run higher still wins.
 */
async function seedOf(orgId: string, configured: string | null): Promise<{ prefix: string; max: number; pad: number }> {
  const skus = await scanSkus(orgId)
  const best = commonestPrefix(skus)
  if (configured) {
    const own = highestUnder(configured, skus)
    return { prefix: configured, max: Math.max(own?.max ?? 0, best?.max ?? 0), pad: own?.width ?? best?.width ?? DEFAULT_SKU_PAD }
  }
  if (best) return { prefix: best.prefix, max: best.max, pad: best.width }
  return { prefix: await slugPrefix(orgId), max: 0, pad: DEFAULT_SKU_PAD }
}

/** A row that holds its prefix and its width: seeded, and nothing left to read off the SKUs. */
const settled = (row: SeriesRow | null): row is SeriesRow & { displayPrefix: string; padLength: number } =>
  !!row?.padLength && !!row.displayPrefix

/**
 * Where the series stands, read and never written: what the next SKU is drawn with. Before the first draw, what the
 * seeding will take, so a look and the draw after it agree.
 */
export async function skuSeries(orgId: string): Promise<SkuSeries> {
  const row = await seriesRow(orgId)
  if (settled(row)) return { prefix: row.displayPrefix, pad: row.padLength, last: Number(row.lastNumber ?? 0) }
  const seed = await seedOf(orgId, row?.displayPrefix || null)
  return {
    prefix: row?.displayPrefix || seed.prefix,
    pad: row?.padLength || seed.pad,
    last: Math.max(Number(row?.lastNumber ?? 0), seed.max),
  }
}

/**
 * Seeds the counter, once: the row takes the highest number, the width and the prefix `seedOf` reads. Every field is
 * only raised or filled, never lowered or replaced, so two first draws at once agree, and a prefix set on the page
 * stays. Answers the prefix and width the row then holds.
 */
async function ensureSeeded(orgId: string): Promise<{ prefix: string; pad: number }> {
  const row = await seriesRow(orgId)
  if (settled(row)) return { prefix: row.displayPrefix, pad: row.padLength }
  const seed = await seedOf(orgId, row?.displayPrefix || null)
  await Sequence.updateOne(
    { orgId, prefix: PRODUCT_SKU_KEY, year: 0 },
    [{
      $set: {
        lastNumber: { $max: [{ $ifNull: ['$lastNumber', 0] }, seed.max] },
        padLength: { $ifNull: ['$padLength', seed.pad] },
        // A literal: a prefix read off the SKUs may begin with `$`, which a pipeline would take for a field.
        displayPrefix: { $ifNull: ['$displayPrefix', { $literal: seed.prefix }] },
        orgId: { $ifNull: ['$orgId', oidOf(orgId)] },
        prefix: { $ifNull: ['$prefix', PRODUCT_SKU_KEY] },
        year: { $ifNull: ['$year', 0] },
      },
    }],
    { upsert: true },
  ).exec()
  return { prefix: row?.displayPrefix || seed.prefix, pad: row?.padLength || seed.pad }
}

/** The first number from `from` on whose SKU no article of the org carries, SKIP_WINDOW numbers to a read. */
async function firstFree(orgId: string, prefix: string, pad: number, from: number): Promise<number> {
  for (let start = from; ; start += SKIP_WINDOW) {
    const wanted = Array.from({ length: SKIP_WINDOW }, (_, i) => formatSku(prefix, start + i, pad))
    const rows = await Product.find({ orgId: oidOf(orgId), sku: { $in: wanted } }, { _id: 0, sku: 1 })
      .lean<Array<{ sku?: string }>>().exec()
    const taken = new Set(rows.map(r => r.sku))
    const i = wanted.findIndex(s => !taken.has(s))
    if (i >= 0) return start + i
  }
}

/** The SKU the next article created without one gets, without drawing it: what the product form shows. */
export async function peekNextSku(orgId: string): Promise<NextSku> {
  const s = await skuSeries(orgId)
  const n = await firstFree(orgId, s.prefix, s.pad, s.last + 1)
  return { next: formatSku(s.prefix, n, s.pad), prefix: s.prefix, pad: s.pad, counter: s.last }
}

/**
 * The next SKU of the org's series, drawn. Two draws at once never get the same one. A SKU an article already carries
 * is skipped: the counter is moved to just below the first free number after it, and drawn again.
 */
export async function allocateSku(orgId: string): Promise<string> {
  const seeded = await ensureSeeded(orgId)
  for (;;) {
    const row = await Sequence.findOneAndUpdate(
      { orgId, prefix: PRODUCT_SKU_KEY, year: 0 },
      { $inc: { lastNumber: 1 } },
      { upsert: true, returnDocument: 'after', projection: { lastNumber: 1, displayPrefix: 1, padLength: 1 } },
    ).lean<SeriesRow>().exec()
    const n = Number(row?.lastNumber ?? 0)
    // The row as the draw left it: a prefix changed on the page this moment is the one this SKU carries.
    const prefix = row?.displayPrefix || seeded.prefix
    const pad = row?.padLength || seeded.pad
    const free = await firstFree(orgId, prefix, pad, n)
    if (free === n) return formatSku(prefix, n, pad)
    await ensureSequenceAtLeast(orgId, PRODUCT_SKU_KEY, 0, free - 1)
  }
}

/** A duplicate key on the SKU: the driver's (`Product.create`) or the repository's (`DuplicateError`). */
export function isDuplicateSku(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; keyPattern?: object; keyValue?: object; fields?: object; message?: unknown }
  if (e.code === 'DUPLICATE') return !!e.fields && 'sku' in e.fields
  if (e.code !== 11000) return false
  const keys = e.keyPattern ?? e.keyValue
  return keys ? 'sku' in keys : /\bsku\b/.test(String(e.message ?? ''))
}

/**
 * Creates an article under the next SKU of the series: `insert` writes it with the SKU it is handed. Should that SKU
 * be taken after all (typed by hand between the look and the write), the next one is drawn: the create is not refused.
 */
export async function createWithNextSku<T>(orgId: string, insert: (sku: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const sku = await allocateSku(orgId)
    try {
      return await insert(sku)
    } catch (e) {
      if (!isDuplicateSku(e) || attempt >= MAX_ATTEMPTS) throw e
      logger.warn({ orgId, sku, attempt }, 'product SKU taken between its draw and the write: drawing the next one')
    }
  }
}

/** The SKU as typed, kept as it is; none, or a blank one, is the next of the series. */
export async function createWithSku<T>(orgId: string, typed: string | undefined, insert: (sku: string) => Promise<T>): Promise<T> {
  return typed?.trim() ? insert(typed) : createWithNextSku(orgId, insert)
}
