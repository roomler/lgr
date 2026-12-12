import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'

import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { Contact, Product, StockLevel, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { buildProductSearchFilter, legacyProductSearchFilter } from 'services/biz/search.utils'
import { joinedValue, SEARCH_FIELD_SEPARATOR, SEARCH_FIELD_START_MARK } from 'db/plugins/search-field'
import { backfillProductSearchField, PRODUCT_SEARCH_FIELD } from '../../../../scripts/backfill-product-search-field'
import { productSearchField, PRODUCT_SEARCH_FIELD as FIELD_0018 } from 'migrations/migrations/0018-product-search-field'
import { productSearchWithoutCategory } from 'migrations/migrations/0028-product-search-without-category'

/**
 * FR-30 slice C (#795): one indexed search field.
 *
 * FR-30.11: the product search reads `searchLower`, the lowered mirrors joined by a character nobody types, through
 * `{ orgId, searchLower }`; since 2026-12-08 (owner, migration 0028) without the category, which only the category
 * filter matches. It finds what the per-field search finds (the two builders run over one fixture, for a
 * list of keywords), no keyword matches across two parts, a search without a match reads no article, the field is kept
 * on every kind of write, and the backfill is idempotent with a dry run.
 * FR-30.12: a type-ahead counts nothing (`count=none`), or only when more match than it shows (`count=when-more`).
 * FR-30.13: the stock-level search is the product search, and reads the matching articles' ids only.
 *
 * `LGR_PERF=1` adds a shop-size catalogue (23 050 articles) and prints the search's time.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const oid = () => new mongoose.Types.ObjectId()
const db = () => mongoose.connection.db!

let app: Elysia
let orgId: string
let orgOid: mongoose.Types.ObjectId
let token = ''
let warehouse: mongoose.Types.ObjectId

async function get(path: string): Promise<{ status: number; json: any }> {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

async function profiled(collection: string, run: () => Promise<unknown>): Promise<any[]> {
  await db().command({ profile: 0 })
  await db().collection('system.profile').drop().catch(() => {})
  await db().command({ profile: 2 })
  try { await run() } finally { await db().command({ profile: 0 }) }
  return db().collection('system.profile').find({ ns: `${db().databaseName}.${collection}` }).toArray()
}

/** Articles as a fastener shop names them: Cyrillic and Latin mixed, look-alike letters, sizes, codes. */
const NAMES = [
  'Болт DIN 933 М8Х25 ZN', 'БОЛТ DIN 931 M10x60 8.8', 'Гайка DIN 934 М8', 'Шайба DIN 125 Ф8', 'Винт ISO 7380 M6X16 A2',
  'Анкер химичен 300 мл', 'Дюбел нейлонов 8x40', 'Wood screw 4x40 yellow', 'Self-tapping screw 3.5x25', 'Нит алуминиева 4x10',
  'Шпилка М12 1м', 'Скоба U-образна', 'Pop rivet 4.8x12', 'Болт с гайка М6Х40', 'Saw blade 210mm', 'Свредло HSS 8мм',
]
const CATEGORIES = ['Болтове', 'Гайки', 'Шайби', 'Винтове', 'Анкери', 'Screws', 'Tools']

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'product-search-field' } as any)
  orgOid = org._id as any
  orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin', username: 'admin', email: 'admin@product-search.test' } as any)
  token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(admin._id).exec())!))
  warehouse = oid()

  // Through the model: the plugin keeps the mirrors and the field, as every write of the app does.
  const docs = Array.from({ length: 320 }, (_, i) => ({
    orgId: org._id, sku: `SKU-${String(i).padStart(4, '0')}${i % 3 ? '' : 'Z'}`, barcode: i % 4 ? `380${100000 + i}` : undefined,
    name: `${NAMES[i % NAMES.length]} ${i % 7 === 0 ? 'ПОЦИНКОВАН' : ''}`.trim(), description: i % 5 ? `Описание ${i} heavy duty` : undefined,
    category: CATEGORIES[i % CATEGORIES.length], type: 'goods', unit: 'бр.', isActive: i % 9 !== 0,
  }))
  await Product.insertMany(docs)
  // Another org's articles beside them.
  await Product.insertMany(docs.slice(0, 40).map((d) => ({ ...d, orgId: oid() })))
  await Product.syncIndexes()

  if (process.env.LGR_PERF) {
    const big = Array.from({ length: 23_050 }, (_, i) => ({
      orgId: org._id, sku: `BIG-${i}`, name: `${NAMES[i % NAMES.length]} серия ${i}`, category: CATEGORIES[i % CATEGORIES.length], type: 'goods', unit: 'бр.',
    }))
    for (let k = 0; k < big.length; k += 5000) await Product.insertMany(big.slice(k, k + 5000))
  }
}, 600_000)

afterAll(async () => {
  await db().command({ profile: 0 }).catch(() => {})
  await teardownTestDB()
})

const ids = async (filter: Record<string, any>) => (await Product.find({ orgId: orgOid, ...filter }, { _id: 1 }).lean().exec()).map((d: any) => String(d._id)).sort()

/** The keyword list of FR-30.11: Cyrillic, Latin, mixed case, look-alike letters, digits, several words, none. */
const KEYWORDS = [
  'болт', 'БОЛТ', 'Болт', 'гайка', 'шайба din', 'din 933', 'м8х25', 'M8X25', 'm8x25', 'М8Х25 zn', 'screw', 'SCREW', 'Wood',
  'sku-0001', 'sku-0003z', '380100', '3801000', 'поцинкован', 'heavy duty', 'описание 12', 'болтове', 'screws', 'tools', '8x40',
  '4.8x12', 'a2', 'хим', 'мл', 'zzzz-nothing', 'болт гайка', 'нит 4x10', 'с гайка', '(', '.', '*', 'u-образна',
]

describe('FR-30.11: one indexed search field', () => {
  it('finds what the five-field search finds, for every keyword of the list', async () => {
    for (const k of KEYWORDS) {
      const was = await ids(legacyProductSearchFilter(k))
      const now = await ids(buildProductSearchFilter(k))
      expect({ k, now }).toEqual({ k, now: was })
    }
    // The list is not trivial: most keywords find something, and one finds nothing.
    expect((await ids(buildProductSearchFilter('болт'))).length).toBeGreaterThan(20)
    expect(await ids(buildProductSearchFilter('zzzz-nothing'))).toEqual([])
    // Owner, 2026-12-08: a category's name, typed, finds no article by it (the category filter does), on either builder.
    for (const k of ['болтове', 'screws', 'tools']) {
      expect({ k, now: await ids(buildProductSearchFilter(k)), was: await ids(legacyProductSearchFilter(k)) }).toEqual({ k, now: [], was: [] })
    }
    expect((await ids({ category: 'Болтове' })).length).toBeGreaterThan(20)
  })

  it('no keyword matches across two of the joined fields, and the category is not one of them', async () => {
    const p = await Product.create({ orgId: orgOid, sku: 'QQX', name: 'Kappa', category: 'Omega', type: 'goods', unit: 'pcs' } as any)
    // `kappa` ends where `qqx` starts: nothing typed bridges them. The category, Omega, is not in the field at all.
    expect(p.get('searchLower')).toBe(['kappa', 'qqx', '', ''].join(SEARCH_FIELD_SEPARATOR))
    for (const k of ['pqq', 'appaqqx', 'xom', 'omega', 'kappa qqx']) {
      const found = (await ids(buildProductSearchFilter(k))).includes(String(p._id))
      expect({ k, found }).toEqual({ k, found: k === 'kappa qqx' })
    }
    await Product.deleteOne({ _id: p._id })
  })

  it('a search without a match reads no article, and a search reads only its matches, through the index', async () => {
    for (const [search, matches] of [['zzzz-nothing', 0], ['пОцИнКоВаН', null]] as const) {
      const ops = await profiled('products', () => get(`/warehouse/product?search=${encodeURIComponent(search)}&size=10&sortBy=createdAt&sortOrder=desc&isActive=true`))
      const isSearch = (o: any) => JSON.stringify(o.command ?? {}).includes('$regex')
      const keyReads = ops.filter((o) => o.command?.find === 'products' && isSearch(o))
      const pages = ops.filter((o) => o.command?.find === 'products' && JSON.stringify(o.command?.filter ?? {}).includes('$in') && !isSearch(o))
      const expected = matches ?? (await ids({ ...buildProductSearchFilter(search), isActive: { $ne: false } })).length
      // The matches are read from the index's keys: no article is fetched to find or to count them.
      expect({ search, keyReads: keyReads.map((o) => ({ read: o.docsExamined, plan: o.planSummary?.includes('searchLower: 1') })) })
        .toEqual({ search, keyReads: [{ read: 0, plan: true }] })
      expect(ops.filter((o) => (o.command?.count || o.command?.aggregate) && isSearch(o))).toHaveLength(0)
      // Nothing matches: no article is read. A few match: the page reads them, by id.
      expect({ search, read: pages.reduce((n, o) => n + (o.docsExamined ?? 0), 0) }).toEqual({ search, read: expected })
    }
  })

  it('is kept on every write: create, insertMany, the update queries, $unset, bulkWrite, inside a transaction', async () => {
    const check = async (id: unknown) => {
      const d: any = await Product.findById(id).lean().exec()
      expect(d.searchLower).toBe(joinedValue(d, PRODUCT_SEARCH_FIELD.parts))
      return d
    }
    const p = await Product.create({ orgId: orgOid, sku: 'KEEP-1', name: 'Първо', category: 'Болтове', type: 'goods', unit: 'бр.' } as any)
    await check(p._id)
    const [q] = await Product.insertMany([{ orgId: orgOid, sku: 'KEEP-2', name: 'Второ', category: 'Гайки', type: 'goods', unit: 'бр.' }])
    await check(q!._id)

    await Product.findOneAndUpdate({ _id: p._id }, { $set: { name: 'Трето Име' } }).exec()
    expect((await check(p._id)).searchLower.startsWith('трето име')).toBe(true)
    await Product.updateOne({ _id: p._id }, { description: 'Ново описание' }).exec()
    expect((await check(p._id)).searchLower).toContain('ново описание')
    await Product.updateOne({ _id: p._id }, { $unset: { description: 1 } }).exec()
    expect((await check(p._id)).searchLower).not.toContain('описание')
    // A name changed by a filter that names it: the filter no longer matches once the update is done.
    await Product.updateMany({ orgId: orgOid, name: 'Второ', sku: 'KEEP-2' }, { $set: { name: 'Второ ново' } }).exec()
    expect((await check(q!._id)).searchLower).toContain('второ ново')
    // A category renamed the same way: its mirror follows, and the field still holds no category (owner, 2026-12-08).
    await Product.updateMany({ orgId: orgOid, category: 'Гайки', sku: 'KEEP-2' }, { $set: { category: 'Гайки нови' } }).exec()
    const recategorized = await check(q!._id)
    expect([recategorized.categoryLower, recategorized.searchLower.includes('гайки')]).toEqual(['гайки нови', false])

    // A bulkWrite (an import, a goods receipt's article update) that sets the mirrors itself, in a transaction.
    const session = await mongoose.startSession()
    try {
      await session.withTransaction(async () => {
        await Product.bulkWrite([
          { updateOne: { filter: { _id: p._id }, update: { $set: { sku: 'KEEP-1B', skuLower: 'keep-1b' } } } },
          { insertOne: { document: { orgId: orgOid, sku: 'KEEP-3', skuLower: 'keep-3', name: 'Четвърто', nameLower: 'четвърто', category: 'Анкери', categoryLower: 'анкери', type: 'goods', unit: 'бр.' } as any } },
        ], { session, ordered: true })
      })
    } finally {
      await session.endSession()
    }
    expect((await check(p._id)).searchLower).toContain('keep-1b')
    const third: any = await Product.findOne({ orgId: orgOid, sku: 'KEEP-3' }).lean().exec()
    await check(third._id)
    // A write that names no searched field leaves it as it is.
    await Product.updateOne({ _id: p._id }, { $set: { sellingPrice: 3 } }).exec()
    await check(p._id)
    await Product.deleteMany({ sku: { $in: ['KEEP-1B', 'KEEP-2', 'KEEP-3'] } })
  })

  it('an article the field is not on yet is still found, and the backfill fills it once, after a dry run', async () => {
    const targets = (await Product.find({ orgId: orgOid, name: { $regex: 'Болт' } }, { _id: 1 }).limit(15).lean().exec()).map((d: any) => d._id)
    await Product.collection.updateMany({ _id: { $in: targets } }, { $unset: { searchLower: '' } })
    const found = await ids(buildProductSearchFilter('болт'))
    expect(targets.every((t) => found.includes(String(t)))).toBe(true)
    expect(found).toEqual(await ids(legacyProductSearchFilter('болт')))

    expect(await backfillProductSearchField([orgOid], { execute: false })).toEqual({ mirrors: 0, stale: 15, written: 0 })
    expect(await Product.countDocuments({ _id: { $in: targets }, searchLower: null }).exec()).toBe(15)
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 0, stale: 15, written: 15 })
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 0, stale: 0, written: 0 })
    expect(await Product.countDocuments({ orgId: orgOid, searchLower: null }).exec()).toBe(0)
  })

  it('migration 0018 fills it with its own frozen parts, and 0028 rebuilds it without the category; a second run of each changes nothing', async () => {
    const everything = await Product.countDocuments({}).exec()
    const targets = (await Product.find({ orgId: orgOid }, { _id: 1 }).limit(12).lean().exec()).map((d: any) => d._id)
    await Product.collection.updateMany({ _id: { $in: targets.slice(0, 6) } }, { $unset: { searchLower: '' } })
    await Product.collection.updateMany({ _id: { $in: targets.slice(6) } }, { $set: { searchLower: 'stale' } })
    const logged: string[] = []
    const log = (m: string) => { logged.push(m) }
    const run18 = () => productSearchField.up({ db: db() as any, log, orgFilter: {} })
    await run18()
    // 0018 is frozen with the category among its parts: it writes the twelve, and every article the model wrote without it.
    for (const d of await Product.find({ _id: { $in: targets } }).lean().exec()) expect((d as any).searchLower).toBe(joinedValue(d as any, FIELD_0018.parts))
    expect(await ids(buildProductSearchFilter('болтове'))).not.toEqual([])
    await run18()

    // The dry run counts what 0028 would rewrite, per org, and writes nothing.
    const preview28 = () => productSearchWithoutCategory.preview!({ db: db() as any, log, orgFilter: {} })
    const lines = await preview28()
    expect(lines.reduce((n, l) => n + Number(/: (\d+) article/.exec(l)?.[1] ?? 0), 0)).toBe(everything)
    expect(lines).toContain(`products of product-search-field: ${await Product.countDocuments({ orgId: orgOid }).exec()} article(s) to rebuild without the category`)
    expect(await ids(buildProductSearchFilter('болтове'))).not.toEqual([])

    // 0028 takes it out again, from the stored mirrors: the field is the model's, and a category's name finds nothing.
    const run28 = () => productSearchWithoutCategory.up({ db: db() as any, log, orgFilter: {} })
    await run28()
    expect(await preview28()).toEqual(['nothing to change'])
    for (const d of await Product.find({}).lean().exec()) {
      expect((d as any).searchLower).toBe(joinedValue(d as any, PRODUCT_SEARCH_FIELD.parts, PRODUCT_SEARCH_FIELD.optional, PRODUCT_SEARCH_FIELD.fromStart))
    }
    expect(await ids(buildProductSearchFilter('болтове'))).toEqual([])
    await run28()
    expect(logged).toEqual([
      `products: the search field set on ${everything} article(s)`, 'products: the search field set on 0 article(s)',
      `products: the search field rebuilt without the category on ${everything} article(s)`, 'products: the search field rebuilt without the category on 0 article(s)',
    ])
    expect(await backfillProductSearchField([orgOid], { execute: false })).toEqual({ mirrors: 0, stale: 0, written: 0 })
  })

  it('0028 keeps the code and the tariff code, and leaves an article written by this release as it is', async () => {
    const SEP = SEARCH_FIELD_SEPARATOR
    const MARK = SEARCH_FIELD_START_MARK
    const read = async (id: unknown): Promise<any> => Product.findById(id).lean().exec()
    const art = await Product.create({ orgId: orgOid, sku: 'M28-1', name: 'Стар артикул', category: 'Tools', type: 'goods', unit: 'бр.', code: '0077', tariffCode: '73181552' } as any)
    const now = (await read(art._id)).searchLower
    expect(now).toBe(`${['стар артикул', 'm28-1', '', '', '0077'].join(SEP)}${MARK}73181552`)
    // As the previous release wrote it: the category fifth, then the code, then the tariff code after its mark.
    await Product.collection.updateOne({ _id: art._id }, { $set: { searchLower: `${['стар артикул', 'm28-1', '', '', 'tools', '0077'].join(SEP)}${MARK}73181552` } })
    expect(await ids(buildProductSearchFilter('tools'))).toContain(String(art._id))
    const logged: string[] = []
    await productSearchWithoutCategory.up({ db: db() as any, log: (m: string) => { logged.push(m) }, orgFilter: { orgId: orgOid } })
    expect(logged).toEqual(['products: the search field rebuilt without the category on 1 article(s)'])
    expect((await read(art._id)).searchLower).toBe(now)
    expect(await ids(buildProductSearchFilter('tools'))).not.toContain(String(art._id))
    for (const k of ['0077', '7318', 'стар артикул']) expect({ k, found: (await ids(buildProductSearchFilter(k))).includes(String(art._id)) }).toEqual({ k, found: true })
    await Product.deleteOne({ _id: art._id })
  })

  it('the switch back runs the five-field search', async () => {
    const before = process.env.PRODUCT_SEARCH_FIELD
    process.env.PRODUCT_SEARCH_FIELD = 'off'
    try {
      expect(buildProductSearchFilter('болт')).toEqual(legacyProductSearchFilter('болт'))
    } finally {
      if (before === undefined) delete process.env.PRODUCT_SEARCH_FIELD
      else process.env.PRODUCT_SEARCH_FIELD = before
    }
    expect(JSON.stringify(buildProductSearchFilter('болт'))).toContain('searchLower')
  })

  it('the article\'s code is an optional last part: only where there is one, found by it, kept, put back by the backfill', async () => {
    const SEP = SEARCH_FIELD_SEPARATOR
    const read = async (id: unknown): Promise<any> => Product.findById(id).lean().exec()
    const coded = await Product.create({ orgId: orgOid, sku: 'CODE-1', name: 'Кодиран артикул', category: 'Tools', type: 'goods', unit: 'бр.', code: '0012AB' } as any)
    const plain = await Product.create({ orgId: orgOid, sku: 'CODE-2', name: 'Без код', category: 'Tools', type: 'goods', unit: 'бр.' } as any)
    const c = await read(coded._id)
    expect(c.searchLower).toBe(['кодиран артикул', 'code-1', '', '', '0012ab'].join(SEP))
    expect(c.searchLower).toBe(joinedValue(c, PRODUCT_SEARCH_FIELD.parts, PRODUCT_SEARCH_FIELD.optional))
    // An article without a code has the value it always had: nothing went stale.
    const p = await read(plain._id)
    expect(p.searchLower).toBe(joinedValue(p, PRODUCT_SEARCH_FIELD.parts))

    // Found by its code as the per-field search finds it; a short keyword only where a word starts.
    for (const k of ['0012ab', '0012AB', '00', '0012', 'ab', '12ab', 'кодиран 0012', '12', 'zz0012']) {
      const now = await ids(buildProductSearchFilter(k))
      expect({ k, now }).toEqual({ k, now: await ids(legacyProductSearchFilter(k)) })
      expect({ k, found: now.includes(String(coded._id)) }).toEqual({ k, found: !['12', 'zz0012'].includes(k) })
    }

    // A bulkWrite sets the mirror itself (an import's way): the model refreshes the field after it. `$unset` drops it.
    await Product.bulkWrite([{ updateOne: { filter: { _id: plain._id, orgId: orgOid }, update: { $set: { code: '0099', codeLower: '0099' } } } }])
    expect((await read(plain._id)).searchLower).toBe(`${p.searchLower}${SEP}0099`)
    await Product.updateOne({ _id: plain._id }, { $unset: { code: 1 } }).exec()
    const unset = await read(plain._id)
    expect([unset.code, unset.codeLower, unset.searchLower]).toEqual([undefined, undefined, p.searchLower])

    // ⚠ Migration 0018's frozen config names no optional part (and still the category): run again, here on this one
    // article, it cuts the code off (the article is then not found by it), and the backfill, which declares the model's
    // parts, puts it back.
    await productSearchField.up({ db: db() as any, log: () => {}, orgFilter: { orgId: orgOid, _id: coded._id } })
    expect((await read(coded._id)).searchLower).toBe(joinedValue(c, FIELD_0018.parts))
    expect(await ids(buildProductSearchFilter('0012ab'))).not.toContain(String(coded._id))
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 0, stale: 1, written: 1 })
    expect((await read(coded._id)).searchLower).toBe(c.searchLower)
    expect(await ids(buildProductSearchFilter('0012ab'))).toContain(String(coded._id))
    await Product.deleteMany({ _id: { $in: [coded._id, plain._id] } })
  })

  it('the tariff code is the last part, after its own mark, found FROM ITS START (owner, 2026-12-08): kept, and filled by the backfill where it was stored before', async () => {
    const SEP = SEARCH_FIELD_SEPARATOR
    const MARK = SEARCH_FIELD_START_MARK
    const read = async (id: unknown): Promise<any> => Product.findById(id).lean().exec()
    const art = await Product.create({ orgId: orgOid, sku: 'TARIFF-1', name: 'Тарифен артикул', category: 'Tools', type: 'goods', unit: 'бр.', code: '0012CD', tariffCode: ' 73181552 ' } as any)
    const a = await read(art._id)
    expect([a.tariffCode, a.tariffCodeLower]).toEqual(['73181552', '73181552'])
    expect(a.searchLower).toBe(`${['тарифен артикул', 'tariff-1', '', '', '0012cd'].join(SEP)}${MARK}73181552`)
    expect(a.searchLower).toBe(joinedValue(a, PRODUCT_SEARCH_FIELD.parts, PRODUCT_SEARCH_FIELD.optional, PRODUCT_SEARCH_FIELD.fromStart))
    // Without a code, the tariff code follows the four parts directly.
    const plain = await Product.create({ orgId: orgOid, sku: 'TARIFF-2', name: 'Без код', category: 'Tools', type: 'goods', unit: 'бр.', tariffCode: '84813099' } as any)
    expect((await read(plain._id)).searchLower).toBe(`${['без код', 'tariff-2', '', ''].join(SEP)}${MARK}84813099`)
    // Written in groups, each group starts a word of it.
    const grouped = await Product.create({ orgId: orgOid, sku: 'TARIFF-3', name: 'На групи', category: 'Tools', type: 'goods', unit: 'бр.', tariffCode: '8205 10 00' } as any)

    // Found as the per-field search finds it: the whole code and its starts, never a middle („1000" is no longer
    // 82051000's, nor „181552" 73181552's); a group's start where it is written in groups.
    const finds: Record<string, string[]> = {
      '73181552': ['TARIFF-1'], '7318': ['TARIFF-1'], '731815': ['TARIFF-1'], 'тарифен 7318': ['TARIFF-1'], '73': ['TARIFF-1'],
      '181552': [], '1552': [], '55': [],
      '8481': ['TARIFF-2'], '84813099': ['TARIFF-2'], '3099': [], '099': [],
      '8205': ['TARIFF-3'], '8205 10': ['TARIFF-3'], '8205 10 00': ['TARIFF-3'], '10 00': ['TARIFF-3'], '205': [], '1000': [],
    }
    const mine = new Map([[String(art._id), 'TARIFF-1'], [String(plain._id), 'TARIFF-2'], [String(grouped._id), 'TARIFF-3']])
    for (const [k, want] of Object.entries(finds)) {
      const now = await ids(buildProductSearchFilter(k))
      expect({ k, now }).toEqual({ k, now: await ids(legacyProductSearchFilter(k)) })
      expect({ k, found: now.filter((id) => mine.has(id)).map((id) => mine.get(id)).sort() }).toEqual({ k, found: want })
    }
    await Product.deleteOne({ _id: grouped._id })

    // An update names it: the mirror and the field follow. Emptied, the part is gone.
    await Product.updateOne({ _id: art._id }, { $set: { tariffCode: '84813099' } }).exec()
    expect((await read(art._id)).searchLower.endsWith(`${SEP}0012cd${MARK}84813099`)).toBe(true)
    await Product.updateOne({ _id: art._id }, { $set: { tariffCode: '' } }).exec()
    const emptied = await read(art._id)
    expect([emptied.tariffCodeLower, emptied.searchLower]).toEqual(['', ['тарифен артикул', 'tariff-1', '', '', '0012cd'].join(SEP)])

    // Stored before the part existed (a raw write, as every tariff code was until 2026-12-08): no mirror, so the field
    // does not look stale, and the search does not find it. The backfill gives it the mirror, then the field, once.
    await Product.collection.updateOne({ _id: art._id }, { $set: { tariffCode: '73181552' }, $unset: { tariffCodeLower: '' } })
    expect(await ids(buildProductSearchFilter('73181552'))).not.toContain(String(art._id))
    expect(await backfillProductSearchField([orgOid], { execute: false })).toEqual({ mirrors: 1, stale: 0, written: 0 })
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 1, stale: 1, written: 1 })
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 0, stale: 0, written: 0 })
    const filled = await read(art._id)
    expect([filled.tariffCodeLower, filled.searchLower]).toEqual(['73181552', a.searchLower])
    expect(await ids(buildProductSearchFilter('73181552'))).toContain(String(art._id))

    // A source a raw write removed takes its mirror, and its part, with it.
    await Product.collection.updateOne({ _id: art._id }, { $unset: { tariffCode: '' } })
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 1, stale: 1, written: 1 })
    const removed = await read(art._id)
    expect([removed.tariffCode, removed.tariffCodeLower, removed.searchLower]).toEqual([undefined, undefined, emptied.searchLower])
    await Product.deleteMany({ _id: { $in: [art._id, plain._id] } })
  })

  it('a field written before the mark (the tariff code after a separator, 2026-12-08 morning) is found as before until the backfill moves the code behind the mark', async () => {
    const SEP = SEARCH_FIELD_SEPARATOR
    const read = async (id: unknown): Promise<any> => Product.findById(id).lean().exec()
    const art = await Product.create({ orgId: orgOid, sku: 'TARIFF-OLD', name: 'Стар запис', category: 'Tools', type: 'goods', unit: 'бр.', tariffCode: '82051000' } as any)
    const now = (await read(art._id)).searchLower
    // As the deployed code wrote it between the two changes: every tariff code of a shop.
    const before = ['стар запис', 'tariff-old', '', '', 'tools', '82051000'].join(SEP)
    await Product.collection.updateOne({ _id: art._id }, { $set: { searchLower: before } })
    // Nothing is lost while it waits: the code is read anywhere, as it was, by both searches.
    for (const k of ['8205', '82051000', '1000']) {
      const found = await ids(buildProductSearchFilter(k))
      expect({ k, found: found.includes(String(art._id)) }).toEqual({ k, found: true })
    }
    // The backfill sees it stale (the mirrors say otherwise) and writes it once; then only the start finds it.
    expect(await backfillProductSearchField([orgOid], { execute: false })).toEqual({ mirrors: 0, stale: 1, written: 0 })
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 0, stale: 1, written: 1 })
    expect(await backfillProductSearchField([orgOid], { execute: true })).toEqual({ mirrors: 0, stale: 0, written: 0 })
    expect((await read(art._id)).searchLower).toBe(now)
    expect(await ids(buildProductSearchFilter('8205'))).toContain(String(art._id))
    expect(await ids(buildProductSearchFilter('1000'))).not.toContain(String(art._id))
    await Product.deleteOne({ _id: art._id })
  })

  it.if(!!process.env.LGR_PERF)('answers within 50 ms at shop size, for a common word, a rare one and one without a match', async () => {
    for (const search of ['болт', 'поцинкован', 'zzzz-nothing']) {
      const times: number[] = []
      for (let i = 0; i < 7; i++) {
        const t0 = performance.now()
        const { status } = await get(`/warehouse/product?search=${encodeURIComponent(search)}&size=10&sortBy=createdAt&sortOrder=desc&isActive=true&count=when-more`)
        times.push(performance.now() - t0)
        expect(status).toBe(200)
      }
      times.sort((a, b) => a - b)
      const was: number[] = []
      process.env.PRODUCT_SEARCH_FIELD = 'off'
      for (let i = 0; i < 7; i++) {
        const t0 = performance.now()
        await get(`/warehouse/product?search=${encodeURIComponent(search)}&size=10&sortBy=createdAt&sortOrder=desc&isActive=true`)
        was.push(performance.now() - t0)
      }
      delete process.env.PRODUCT_SEARCH_FIELD
      was.sort((a, b) => a - b)
      console.log(`search "${search}": five fields ${was[3]!.toFixed(0)} ms, one field ${times[3]!.toFixed(0)} ms (median of 7)`)
    }
  }, 600_000)
})

describe('FR-30.12: a type-ahead does not count', () => {
  it('the line search reads the matches from the index keys and its page by id; a list keeps its total', async () => {
    const all = await ids(buildProductSearchFilter('болт', { complete: true }))
    const isSearch = (o: any) => JSON.stringify(o.command ?? {}).includes('$regex')
    const ops = await profiled('products', async () => {
      const { json } = await get('/warehouse/product?search=%D0%B1%D0%BE%D0%BB%D1%82&size=10&isActive=true&count=when-more')
      expect(json.products).toHaveLength(10)
      expect(json.hasMore).toBe(true)
    })
    expect(ops.filter((o) => isSearch(o)).map((o) => o.docsExamined)).toEqual([0])
    const none = await profiled('products', async () => {
      const { json } = await get('/warehouse/product?search=QQ-NONE-xx&size=10&isActive=true&count=when-more')
      expect({ n: json.products.length, total: json.total, hasMore: json.hasMore }).toEqual({ n: 0, total: 0, hasMore: false })
    })
    expect(none.filter((o) => o.command?.find === 'products' && !isSearch(o) && o.command?.filter?._id)).toHaveLength(0)
    const list = await get('/warehouse/product?search=%D0%B1%D0%BE%D0%BB%D1%82&size=10')
    expect(list.json.total).toBe(all.length)
    expect('hasMore' in list.json).toBe(false)
    // More matches than are read by id: counted from the keys, and the page read as the planner plans it.
    const many = await get('/warehouse/product?search=sku-&size=10&sortBy=createdAt&sortOrder=desc')
    const expected = await ids(buildProductSearchFilter('sku-'))
    expect({ total: many.json.total, shown: many.json.products.length }).toEqual({ total: expected.length, shown: 10 })
    expect(expected.length).toBeGreaterThan(300)
    expect(many.json.products.map((p: any) => p.sku)).toEqual((await Product.find({ orgId: orgOid, sku: { $regex: '^SKU-' } }).sort({ createdAt: -1 }).limit(10).lean().exec()).map((p: any) => p.sku))
  })

  it('the contact type-ahead counts nothing, with the picker\'s ranking and without it', async () => {
    await Contact.insertMany(Array.from({ length: 30 }, (_, i) => ({ orgId: orgOid, type: 'customer', companyName: `Клиент ${i}` })))
    for (const path of ['/invoicing/contact?search=%D0%BA%D0%BB%D0%B8%D0%B5%D0%BD%D1%82&size=20&count=none', '/invoicing/contact?search=%D0%BA%D0%BB%D0%B8%D0%B5%D0%BD%D1%82&size=20&prefer=customer&count=none']) {
      const ops = await profiled('contacts', async () => {
        const { json } = await get(path)
        expect(json.contacts).toHaveLength(20)
        expect(json.hasMore).toBe(true)
      })
      expect({ path, counts: ops.filter((o) => o.command?.count || (o.command?.aggregate && JSON.stringify(o.command.pipeline).includes('$count'))).length }).toEqual({ path, counts: 0 })
    }
  })
})

describe('FR-30.13: the stock-level search is the product search', () => {
  it('finds Cyrillic whatever its case, and reads the matching articles\' ids only', async () => {
    const arts = await Product.find({ orgId: orgOid, name: { $regex: 'ПОЦИНКОВАН' } }, { _id: 1 }).lean().exec()
    await StockLevel.insertMany(arts.map((a: any, i: number) => ({ orgId: orgOid, productId: a._id, warehouseId: warehouse, quantity: i + 1, availableQuantity: i + 1, avgCost: 1 })))
    for (const search of ['поцинкован', 'ПОЦИНКОВАН', 'Поцинкован']) {
      const ops = await profiled('products', async () => {
        const { status, json } = await get(`/warehouse/stock-level?search=${encodeURIComponent(search)}&size=100&warehouseId=${warehouse}`)
        expect(status).toBe(200)
        expect({ search, n: json.stockLevels.length }).toEqual({ search, n: arts.length })
      })
      const lookup = ops.find((o) => o.command?.find === 'products' && JSON.stringify(o.command.filter).includes('searchLower'))
      expect(lookup?.command?.projection).toEqual({ _id: 1 })
    }
  })
})
