import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestOrg, createTestProduct, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { AuditLog, Org, PriceUpdateRun, Product, ProductCategory, Role, User } from 'db/models'
import { marginOver } from 'config/price-precision'
import { PRICE_LEVEL_CAPS, type CapabilityId } from 'config/access'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { auditHealth, generateCorrelationId } from 'services/biz/audit-log.service'
import { PRICE_UPDATE_BATCH } from 'services/biz/bulk-pricing.service'
import { priceRunHash } from 'services/biz/price-update-run.service'

/**
 * #1224 — Update Prices: `POST /warehouse/bulk-pricing/update`, which replaces Bulk Pricing's `/adjust`.
 *
 *   - the scope: the list's filter over every page, the ticked ids, and their union, as the export reads a selection;
 *     never an article of another organisation;
 *   - the arithmetic: exactly the ticked prices, by exactly their percentages, rounded as prices are; a changed slot is
 *     fixed by hand with its margin over the purchase price; nothing unticked and no other field moves;
 *   - the dry run counts and writes nothing; the real run writes the audit as Bulk Pricing wrote it;
 *   - the gates: Bulk Pricing's write right (403), and a price the role does not see (422);
 *   - #1231: a run under its `Idempotency-Key` is applied once, and one whose request died is finished, not redone.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let org: any
let orgId: string
let other: any
const tokens: Record<string, string> = {}
const people: Record<string, string> = {}

async function personWith(key: string, caps: CapabilityId[] | null): Promise<void> {
  const person = await createTestUser(org._id, { role: caps ? 'member' : 'admin', username: `prices-${key}`, email: `${key}@prices.test` } as any)
  people[key] = String(person._id)
  if (caps) {
    const role: any = await Role.create({ orgId: org._id, name: `Prices ${key}`, caps, isBuiltin: false, edited: true, version: 1, legacy: { role: 'member', permissions: [] } } as any)
    await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(person._id)
    forgetRole(role._id)
  }
  tokens[key] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(person._id).exec())!))
}

async function update(body: unknown, who = 'admin', forOrg = orgId, key?: string) {
  const res = await app.handle(new Request(`http://localhost/api/org/${forOrg}/warehouse/bulk-pricing/update`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}

/** A run the dialog confirmed: the admin's, under its key. */
const confirmed = (key: string, body: unknown) => update(body, 'admin', orgId, key)

async function list(query: string) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/warehouse/product?${query}`, { headers: { authorization: `Bearer ${tokens.admin}` } }))
  return (await res.json()) as any
}

const lean = (id: unknown) => Product.findById(id).lean().exec() as Promise<any>
const tier = (name: string, finalPrice: number, percent = 0, manualOverride = false, extra: Record<string, unknown> = {}) =>
  ({ name, finalPrice, percent, manualOverride, ...extra })

/** A product of its own for one case: a tag no other case uses, so a filter by it names this case's articles alone. */
let seq = 0
async function product(tag: string, over: Record<string, unknown> = {}) {
  return createTestProduct(org._id, { sku: `UP-${String(++seq).padStart(4, '0')}`, name: `Article ${seq}`, tags: [tag], ...over } as any)
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  org = await createTestOrg({ slug: 'update-prices' } as any)
  orgId = String(org._id)
  other = await createTestOrg({ slug: 'update-prices-other' } as any)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()

  await personWith('admin', null)
  // What reads the products and works on nothing priced: no Bulk Pricing right at all.
  await personWith('reader', ['products.view', 'products.lookup', 'products.costs', ...PRICE_LEVEL_CAPS])
  // Bulk Pricing's write right, on a role that does not see the costs nor „Цена 4" (made by hand: a role saved in the
  // editor gets every price with it, `levels.ts#EVERY_PRICE`).
  await personWith('blind', ['products.view', 'products.lookup', 'bulk-pricing.edit', ...PRICE_LEVEL_CAPS.filter((c) => c !== 'products.price:4')])
}, 120_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('the scope: the list\'s result on every page, the ticked articles, their union', () => {
  it('changes every article the filter matches, past the list\'s first page, and nothing else', async () => {
    const tag = 'scope-filter'
    const hits = []
    for (let i = 0; i < 25; i++) hits.push(await product(tag, { sellingPrice: 10 + i }))
    const miss = await product('scope-other', { sellingPrice: 10 })
    const retired = await product(tag, { sellingPrice: 10, isActive: false })

    // The list shows ten a page: the run takes all 25 active ones, as the list's filter (with its Status) names them.
    const page = await list(`tags=${tag}&isActive=true&page=0&size=10`)
    expect(page.products).toHaveLength(10)
    expect(page.total).toBe(25)

    const r = await update({ filter: { tags: tag, isActive: 'true' }, prices: [{ key: 'sellingPrice', percent: 10 }] })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ dryRun: false, matched: 25, productsUpdated: 25, pricesAdjusted: 25, skipped: 0 })
    for (const [i, p] of hits.entries()) expect((await lean(p._id)).sellingPrice).toBe(Math.round((10 + i) * 1.1 * 10000) / 10000)
    expect((await lean(miss._id)).sellingPrice).toBe(10)
    expect((await lean(retired._id)).sellingPrice).toBe(10)
  })

  it('the ticked ids, and "all that match" beside them: the union, each article once', async () => {
    const tag = 'scope-union'
    const a = await product(tag, { sellingPrice: 100 })
    const b = await product(tag, { sellingPrice: 100 })
    const ticked = await product('scope-union-ticked', { sellingPrice: 100 })
    const untouched = await product('scope-union-ticked', { sellingPrice: 100 })

    const only = await update({ productIds: [String(ticked._id)], prices: [{ key: 'sellingPrice', percent: 5 }] })
    expect(only.json.productsUpdated).toBe(1)
    expect((await lean(ticked._id)).sellingPrice).toBe(105)

    // `a` named twice (ticked and matched) moves once.
    const both = await update({ productIds: [String(ticked._id), String(a._id)], filter: { tags: tag }, prices: [{ key: 'sellingPrice', percent: 10 }] })
    expect(both.json).toMatchObject({ matched: 3, productsUpdated: 3, pricesAdjusted: 3 })
    expect((await lean(a._id)).sellingPrice).toBe(110)
    expect((await lean(b._id)).sellingPrice).toBe(110)
    expect((await lean(ticked._id)).sellingPrice).toBe(115.5)
    expect((await lean(untouched._id)).sellingPrice).toBe(100)
  })

  it('never reaches another organisation\'s articles: not by id, not by a filter', async () => {
    const tag = 'scope-foreign'
    const mine = await product(tag, { sellingPrice: 10 })
    const theirs = await createTestProduct(other._id, { sku: 'FOREIGN-1', tags: [tag], sellingPrice: 10 } as any)

    const r = await update({ productIds: [String(theirs._id), String(mine._id)], filter: { tags: tag }, prices: [{ key: 'sellingPrice', percent: 50 }] })
    expect(r.json).toMatchObject({ matched: 1, productsUpdated: 1 })
    expect((await lean(mine._id)).sellingPrice).toBe(15)
    expect((await lean(theirs._id)).sellingPrice).toBe(10)

    // And another organisation's address is the tenant guard's: 403 before anything is read.
    expect((await update({ filter: { tags: tag }, prices: [{ key: 'sellingPrice', percent: 50 }] }, 'admin', String(other._id))).status).toBe(403)
    expect((await lean(theirs._id)).sellingPrice).toBe(10)
  })

  it('names nothing without ids or a filter (422), and an empty filter is the whole catalogue as the list shows it', async () => {
    const r = await update({ prices: [{ key: 'sellingPrice', percent: 10 }] })
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('no_articles')
    const counted = await update({ filter: {}, prices: [{ key: 'sellingPrice', percent: 10 }], dryRun: true })
    expect(counted.json.matched).toBe(await Product.countDocuments({ orgId: org._id }))
  })

  it('a supplier filter is refused to a role that does not read bills, as the list refuses it', async () => {
    const r = await update({ filter: { supplierId: String(other._id) }, prices: [{ key: 'sellingPrice', percent: 10 }] }, 'blind')
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('capability_required')
  })
})

describe('the dry run', () => {
  it('counts the articles and the prices that would change, and writes nothing', async () => {
    const tag = 'dry-run'
    const a = await product(tag, { sellingPrice: 10, purchasePrice: 5 })
    const zero = await product(tag, { sellingPrice: 0, purchasePrice: 0 })
    const before = await lean(a._id)
    // This case's entries only: the earlier cases' are written after their answers, and may still be landing.
    const entries = () => AuditLog.countDocuments({
      orgId: org._id,
      $or: [{ entityId: { $in: [a._id, zero._id] } }, { action: 'bulk_price_adjust', 'changes.newValue.filter.tags': tag }],
    })

    const r = await update({ filter: { tags: tag }, prices: [{ key: 'sellingPrice', percent: 10 }, { key: 'purchasePrice', percent: 10 }], dryRun: true })
    expect(r.status).toBe(200)
    // The article at 0 is named and changes nothing: a price of 0 stays 0.
    expect(r.json).toEqual({ dryRun: true, matched: 2, productsUpdated: 1, pricesAdjusted: 2, skipped: 0 })
    const after = await lean(a._id)
    expect(after.sellingPrice).toBe(10)
    expect(after.purchasePrice).toBe(5)
    expect(after.updatedAt).toEqual(before.updatedAt)
    expect((await lean(zero._id)).sellingPrice).toBe(0)
    await Bun.sleep(50)
    expect(await entries()).toBe(0)
  })
})

describe('the arithmetic: exactly the ticked prices, by exactly their percentages', () => {
  it('rounds to eight decimals (four until #1254), a half away from zero; a negative percentage lowers', async () => {
    const tag = 'rounding'
    const a = await product(tag, { purchasePrice: 0.0472, sellingPrice: 19.99 })
    const b = await product(tag, { purchasePrice: 0.00012345, sellingPrice: 0.00005 })
    await update({ filter: { tags: tag }, prices: [{ key: 'purchasePrice', percent: 10 }, { key: 'sellingPrice', percent: -15 }] })
    expect(await lean(a._id)).toMatchObject({ purchasePrice: 0.05192, sellingPrice: 16.9915 })
    // 0.00012345 × 1.1 = 0.000135795: a half at the ninth decimal, up. 0.00005 × 0.85 = 0.0000425, which four made 0.
    expect(await lean(b._id)).toMatchObject({ purchasePrice: 0.0001358, sellingPrice: 0.0000425 })
  })

  it('a ticked slot takes its new price fixed by hand, with its margin over the purchase price; the rest of the article stays', async () => {
    const tag = 'tiers'
    const contact = await createTestContact(org._id)
    const a = await product(tag, {
      name: 'Болт М8', sku: 'UP-TIERS', purchasePrice: 10, sellingPrice: 15, unit: 'бр', category: 'Болтове', tags: [tag, 'DIN 933'],
      priceTiers: [
        tier('Доставна цена', 9, -10, true),
        tier('Цена на едро', 12, 20),
        tier('Цена 4', 11, 10, false, { tags: ['Цена 4'], contactIds: [contact._id], minQuantity: 5 }),
      ],
    })
    const before = await lean(a._id)
    const r = await update({ filter: { tags: tag }, prices: [{ key: 'tier_4', percent: 20 }] })
    expect(r.json).toMatchObject({ productsUpdated: 1, pricesAdjusted: 1 })

    const after = await lean(a._id)
    expect(after.priceTiers[2]).toMatchObject({ name: 'Цена 4', finalPrice: 13.2, manualOverride: true, percent: marginOver(10, 13.2), tags: ['Цена 4'], minQuantity: 5 })
    expect(after.priceTiers[2].contactIds.map(String)).toEqual([String(contact._id)])
    // The unticked slots, the selling and purchase prices, and every other field: as they were.
    expect(after.priceTiers[0]).toEqual(before.priceTiers[0])
    expect(after.priceTiers[1]).toEqual(before.priceTiers[1])
    for (const field of ['name', 'sku', 'unit', 'category', 'purchasePrice', 'sellingPrice', 'tags', 'nameLower', 'searchLower', 'createdAt']) {
      expect({ field, value: after[field] }).toEqual({ field, value: before[field] })
    }
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
  })

  it('a moved purchase price moves no unticked slot\'s price: a fixed or following slot keeps its price at its new margin', async () => {
    const tag = 'purchase-moves'
    const a = await product(tag, {
      purchasePrice: 10, sellingPrice: 15,
      priceTiers: [tier('Цена 1', 12, 20), tier('Цена 2', 14, 0, true), tier('Цена 3', 15, 0)],
    })
    await update({ filter: { tags: tag }, prices: [{ key: 'purchasePrice', percent: 10 }] })
    const after = await lean(a._id)
    expect(after.purchasePrice).toBe(11)
    expect(after.sellingPrice).toBe(15)
    expect(after.priceTiers.map((t: any) => [t.finalPrice, t.percent, t.manualOverride])).toEqual([
      [12, marginOver(11, 12), false],
      [14, marginOver(11, 14), true],
      // The backfill's slot (the selling price at 0 %) follows nothing: left as stored.
      [15, 0, false],
    ])
  })

  it('"every other price" scales the prices by contact, by tag and by category, and nothing else', async () => {
    const tag = 'other-prices'
    const contact = await createTestContact(org._id)
    const category = await ProductCategory.create({ orgId: org._id, name: 'Other prices' } as any)
    const a = await product(tag, {
      sellingPrice: 20,
      customPrices: [{ name: 'Client', contactId: contact._id, price: 10 }],
      tagPrices: [{ name: 'Loyal', tag: 'loyal', price: 8 }],
      categoryPrices: [{ name: 'Cat', categoryId: category._id, price: 4.5 }],
      priceTiers: [tier('Цена 1', 18, 0)],
    })
    const r = await update({ filter: { tags: tag }, prices: [{ key: 'other', percent: -10 }] })
    expect(r.json).toMatchObject({ productsUpdated: 1, pricesAdjusted: 3 })
    const after = await lean(a._id)
    expect(after.customPrices[0]).toMatchObject({ name: 'Client', price: 9 })
    expect(String(after.customPrices[0].contactId)).toBe(String(contact._id))
    expect(after.tagPrices[0]).toMatchObject({ name: 'Loyal', tag: 'loyal', price: 7.2 })
    expect(after.categoryPrices[0]).toMatchObject({ name: 'Cat', price: 4.05 })
    expect(after.sellingPrice).toBe(20)
    expect(after.priceTiers[0]).toMatchObject({ finalPrice: 18, percent: 0, manualOverride: false })
  })

  it('the same percentage for several prices moves each by it', async () => {
    const tag = 'same-percent'
    const a = await product(tag, { purchasePrice: 2, sellingPrice: 4, priceTiers: [tier('Цена на едро', 3, 50), tier('Цена 0', 3.5, 75)] })
    const prices = ['purchasePrice', 'sellingPrice', 'tier_wholesale', 'tier_0'].map((key) => ({ key, percent: 5 }))
    expect((await update({ filter: { tags: tag }, prices })).json).toMatchObject({ productsUpdated: 1, pricesAdjusted: 4 })
    const after = await lean(a._id)
    expect([after.purchasePrice, after.sellingPrice, after.priceTiers[0].finalPrice, after.priceTiers[1].finalPrice]).toEqual([2.1, 4.2, 3.15, 3.675])
    expect(after.priceTiers.map((t: any) => t.percent)).toEqual([marginOver(2.1, 3.15), marginOver(2.1, 3.675)])
  })
})

describe('the audit, as Bulk Pricing wrote it', () => {
  it('one entry for the run and one per changed article, each price before and after, under one correlation id', async () => {
    const tag = 'audit'
    const a = await product(tag, { name: 'Audited bolt', sellingPrice: 10, priceTiers: [tier('Цена 4', 8, 0)] })
    const zero = await product(tag, { name: 'Free sample', sellingPrice: 0 })
    const r = await update({ filter: { tags: tag }, prices: [{ key: 'sellingPrice', percent: 10 }, { key: 'tier_4', percent: 10 }] })
    expect(r.json.productsUpdated).toBe(1)

    let child: any = null
    for (let i = 0; i < 40 && !child; i++) {
      child = await AuditLog.findOne({ orgId: org._id, action: 'update', entityId: a._id }).lean().exec()
      if (!child) await Bun.sleep(25)
    }
    expect(child).toMatchObject({ module: 'warehouse', entityType: 'product', entityName: 'Audited bolt' })
    expect(child.changes.map(({ field, oldValue, newValue }: any) => ({ field, oldValue, newValue }))).toEqual([
      { field: 'sellingPrice', oldValue: 10, newValue: 11 },
      { field: 'priceTiers.Цена 4', oldValue: 8, newValue: 8.8 },
    ])
    let parent: any = null
    for (let i = 0; i < 40 && !parent; i++) {
      parent = await AuditLog.findOne({ orgId: org._id, action: 'bulk_price_adjust', correlationId: child.correlationId }).lean().exec()
      if (!parent) await Bun.sleep(25)
    }
    expect(parent).toMatchObject({ module: 'warehouse', entityType: 'product', entityName: 'Update Prices' })
    expect(parent.changes[0].field).toBe('bulkAdjust')
    expect(parent.changes[0].newValue).toMatchObject({ filter: { tags: tag }, productsUpdated: 1, pricesAdjusted: 2 })
    // An article whose prices did not change has no entry.
    expect(await AuditLog.countDocuments({ orgId: org._id, action: 'update', entityId: zero._id })).toBe(0)
  })
})

describe('who may change prices', () => {
  it('a role without Bulk Pricing\'s write right: 403, nothing written', async () => {
    const a = await product('gate-reader', { sellingPrice: 10 })
    const r = await update({ productIds: [String(a._id)], prices: [{ key: 'sellingPrice', percent: 10 }] }, 'reader')
    expect(r.status).toBe(403)
    expect((await lean(a._id)).sellingPrice).toBe(10)
  })

  it('a price the role does not see: 422 in words, naming it, nothing written', async () => {
    const a = await product('gate-blind', { purchasePrice: 5, sellingPrice: 10, priceTiers: [tier('Цена 4', 9, 0)] })
    const r = await update({ productIds: [String(a._id)], prices: [{ key: 'sellingPrice', percent: 10 }, { key: 'purchasePrice', percent: 10 }, { key: 'tier_4', percent: 10 }] }, 'blind')
    expect(r.status).toBe(422)
    expect(r.json).toMatchObject({ code: 'price_not_visible', keys: ['purchasePrice', 'tier_4'] })
    expect(r.json.message).toBe('Your role does not see the purchase price, „Цена 4": it cannot change them.')
    expect(await lean(a._id)).toMatchObject({ purchasePrice: 5, sellingPrice: 10 })
    // What it sees, it changes.
    const ok = await update({ productIds: [String(a._id)], prices: [{ key: 'sellingPrice', percent: 10 }] }, 'blind')
    expect(ok.json).toMatchObject({ productsUpdated: 1 })
  })

  it('the body is a whitelist: no unknown price, no percentage at or below -100, no price twice', async () => {
    const a = await product('gate-body', { sellingPrice: 10 })
    const ids = [String(a._id)]
    expect((await update({ productIds: ids, prices: [{ key: 'tier_99', percent: 10 }] })).status).toBe(422)
    expect((await update({ productIds: ids, prices: [{ key: 'sellingPrice', percent: -100 }] })).status).toBe(422)
    expect((await update({ productIds: ids, prices: [] })).status).toBe(422)
    const twice = await update({ productIds: ids, prices: [{ key: 'sellingPrice', percent: 1 }, { key: 'sellingPrice', percent: 2 }] })
    expect(twice.status).toBe(422)
    expect(twice.json.code).toBe('duplicate_price')
    expect((await lean(a._id)).sellingPrice).toBe(10)
  })
})

describe('#1231: a run under its Idempotency-Key is applied once', () => {
  const raise = (tag: string, percent = 10) => ({ filter: { tags: tag }, prices: [{ key: 'sellingPrice', percent }] })
  const runOf = (key: string) => PriceUpdateRun.findOne({ orgId: org._id, clientKey: key }).lean().exec() as Promise<any>
  const selling = async (ids: unknown[]) => (await Product.find({ _id: { $in: ids } }, { sellingPrice: 1 }).sort({ _id: 1 }).lean().exec()).map((p: any) => p.sellingPrice)
  const articleEntries = (correlationId: unknown, ids?: unknown[]) =>
    AuditLog.countDocuments({ orgId: org._id, action: 'update', correlationId, ...(ids ? { entityId: { $in: ids } } : {}) })
  const runEntries = (correlationId: unknown) => AuditLog.countDocuments({ orgId: org._id, action: 'bulk_price_adjust', correlationId })

  /** A run as a request leaves it in the database: the admin's, under `key`, for `body`. */
  const seededRun = (key: string, body: ReturnType<typeof raise>, over: Record<string, unknown>) => PriceUpdateRun.create({
    orgId: org._id, clientKey: key, requestHash: priceRunHash(body), userId: people.admin, prices: body.prices,
    correlationId: generateCorrelationId(), ...over,
  })

  it('the same key twice moves the prices once and answers the same; the audit is written once, with the prices', async () => {
    const tag = 'once'
    const a = await product(tag, { sellingPrice: 10 })
    const b = await product(tag, { sellingPrice: 20 })
    const first = await confirmed('once-key-0001', raise(tag))
    expect(first.status).toBe(200)
    expect(first.json).toEqual({ dryRun: false, matched: 2, productsUpdated: 2, pricesAdjusted: 2, skipped: 0 })

    const again = await confirmed('once-key-0001', raise(tag))
    expect(again.status).toBe(200)
    expect(again.json).toEqual(first.json)
    expect(await selling([a._id, b._id])).toEqual([11, 22])

    const run = await runOf('once-key-0001')
    expect(run).toMatchObject({ matched: 2, processed: 2, productsUpdated: 2, pricesAdjusted: 2, skipped: 0 })
    expect(String(run.userId)).toBe(people.admin)
    expect(run.completedAt).toBeInstanceOf(Date)
    expect(run.holder).toBeUndefined()
    expect(run.leaseUntil).toBeUndefined()
    // Committed with the prices, so already there when the answer is: one per article and one for the run, none twice.
    expect(await articleEntries(run.correlationId, [a._id, b._id])).toBe(2)
    expect(await runEntries(run.correlationId)).toBe(1)

    // Another key is another run.
    expect((await confirmed('once-key-0002', raise(tag))).json.productsUpdated).toBe(2)
    expect(await selling([a._id, b._id])).toEqual([12.1, 24.2])
  })

  it('two requests under one key at once: one run, the prices moved once', async () => {
    const tag = 'at-once'
    const a = await product(tag, { sellingPrice: 10 })
    const both = await Promise.all([confirmed('at-once-key-01', raise(tag)), confirmed('at-once-key-01', raise(tag))])
    // The other is told the run is going (409), or, when it came after the run was done, given its outcome.
    expect(both.map((r) => r.status)).toContain(200)
    for (const r of both) if (r.status !== 200) expect({ status: r.status, code: r.json.code }).toEqual({ status: 409, code: 'idempotency_in_progress' })
    expect(await selling([a._id])).toEqual([11])
    expect(await PriceUpdateRun.countDocuments({ orgId: org._id, clientKey: 'at-once-key-01' })).toBe(1)
  })

  it('the same key with another body: 422 in words, and nothing moves again', async () => {
    const tag = 'reused'
    const a = await product(tag, { sellingPrice: 10 })
    await confirmed('reused-key-001', raise(tag))
    const other = await confirmed('reused-key-001', raise(tag, 20))
    expect(other.status).toBe(422)
    expect(other.json).toMatchObject({ code: 'idempotency_key_reused', message: 'This Idempotency-Key was already used for a different request' })
    expect(await selling([a._id])).toEqual([11])
  })

  it('while a request holds the run: 409 in words, and nothing moves', async () => {
    const tag = 'held'
    const a = await product(tag, { sellingPrice: 10 })
    // As a request still working on it leaves it: its lease live, nothing committed yet.
    await seededRun('held-key-0001', raise(tag), { matched: 1, holder: 'a-live-request', leaseUntil: new Date(Date.now() + 60_000) })
    const r = await confirmed('held-key-0001', raise(tag))
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'idempotency_in_progress' })
    expect(r.json.message).toContain('still running')
    expect(await selling([a._id])).toEqual([10])
    expect(await runOf('held-key-0001')).toMatchObject({ holder: 'a-live-request', processed: 0 })
  })

  it('a run whose request died is finished after the last batch it committed, and answers the whole run', async () => {
    const tag = 'resumed'
    const made = [await product(tag, { sellingPrice: 10 }), await product(tag, { sellingPrice: 10 }), await product(tag, { sellingPrice: 10 })]
    const [first, ...rest] = made.map((p: any) => p._id).sort((x: any, y: any) => String(x).localeCompare(String(y)))
    // As a request that died leaves it: its first batch (the first article in id order) committed with its price, and
    // its lease lapsed.
    await Product.updateOne({ _id: first }, { $set: { sellingPrice: 11 } }).exec()
    const dead = await seededRun('resumed-key-01', raise(tag), {
      cursor: first, matched: 3, processed: 1, productsUpdated: 1, pricesAdjusted: 1, holder: 'a-dead-request', leaseUntil: new Date(Date.now() - 1000),
    })

    const r = await confirmed('resumed-key-01', raise(tag))
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ dryRun: false, matched: 3, productsUpdated: 3, pricesAdjusted: 3, skipped: 0 })
    // Every article once: the first not again.
    expect(await selling([first, ...rest])).toEqual([11, 11, 11])
    // This request's entries are the articles it priced; the run's own entry is written once, by whoever finishes it.
    expect(await articleEntries(dead.correlationId, rest)).toBe(2)
    expect(await articleEntries(dead.correlationId, [first])).toBe(0)
    expect(await runEntries(dead.correlationId)).toBe(1)
    expect(await runOf('resumed-key-01')).toMatchObject({ processed: 3, cursor: rest[1] })
  })

  it('a run that fails part way lets go of the run at once, and the same key goes on after the last batch committed', async () => {
    const tag = 'cut'
    const n = PRICE_UPDATE_BATCH + 1
    await Product.insertMany(Array.from({ length: n }, (_, i) => ({
      orgId: org._id, sku: `CUT-${String(i).padStart(5, '0')}`, name: `Cut ${i}`, category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 5, sellingPrice: 10, currency: 'EUR', taxRate: 20, tags: [tag], isActive: true,
    })))
    const atEleven = () => Product.countDocuments({ orgId: org._id, tags: tag, sellingPrice: 11 })

    // The second batch's write fails, as a lost database would fail it.
    const write = Product.bulkWrite.bind(Product)
    let writes = 0
    const spy = spyOn(Product, 'bulkWrite').mockImplementation(((ops: any, opts: any) => {
      if (++writes === 2) throw new Error('The database went away')
      return write(ops, opts)
    }) as any)
    let cut: Awaited<ReturnType<typeof confirmed>>
    try {
      cut = await confirmed('cut-key-00001', raise(tag))
    } finally {
      spy.mockRestore()
    }
    expect(cut.status).toBe(500)
    expect(await atEleven()).toBe(PRICE_UPDATE_BATCH)
    const left = await runOf('cut-key-00001')
    expect(left).toMatchObject({ matched: n, processed: PRICE_UPDATE_BATCH, productsUpdated: PRICE_UPDATE_BATCH })
    expect(left.completedAt).toBeUndefined()
    // Let go: no lease to wait out.
    expect(left.holder).toBeUndefined()
    expect(left.leaseUntil).toBeUndefined()

    const again = await confirmed('cut-key-00001', raise(tag))
    expect(again.status).toBe(200)
    expect(again.json).toEqual({ dryRun: false, matched: n, productsUpdated: n, pricesAdjusted: n, skipped: 0 })
    expect(await atEleven()).toBe(n)
    expect(await articleEntries(left.correlationId)).toBe(n)
    expect(await runEntries(left.correlationId)).toBe(1)
  }, 60_000)

  it('entries that cannot be written never fail the prices: the batch commits without them, and the failure is counted', async () => {
    const tag = 'entries-refused'
    const a = await product(tag, { sellingPrice: 10 })
    const failedBefore = auditHealth().writeFailures
    const insert = AuditLog.insertMany.bind(AuditLog)
    let inserts = 0
    const spy = spyOn(AuditLog, 'insertMany').mockImplementation(((docs: any, opts: any) => {
      if (++inserts === 1) throw new Error('The audit store refused it')
      return insert(docs, opts)
    }) as any)
    let r: Awaited<ReturnType<typeof confirmed>>
    try {
      r = await confirmed('entries-key-01', raise(tag))
    } finally {
      spy.mockRestore()
    }
    expect(r.status).toBe(200)
    expect(r.json.productsUpdated).toBe(1)
    expect(await selling([a._id])).toEqual([11])
    expect(auditHealth().writeFailures).toBe(failedBefore + 1)
    const run = await runOf('entries-key-01')
    expect(await articleEntries(run.correlationId)).toBe(0)
    expect(await runEntries(run.correlationId)).toBe(1)
  })

  it('a dry run is never keyed: it counts, and leaves no run behind', async () => {
    const tag = 'dry-keyed'
    const a = await product(tag, { sellingPrice: 10 })
    const r = await confirmed('dry-key-000001', { ...raise(tag), dryRun: true })
    expect(r.json).toEqual({ dryRun: true, matched: 1, productsUpdated: 1, pricesAdjusted: 1, skipped: 0 })
    expect(await runOf('dry-key-000001')).toBeNull()
    // So the run confirmed after it, under the same key, is a run of its own.
    expect((await confirmed('dry-key-000001', raise(tag))).json.productsUpdated).toBe(1)
    expect(await selling([a._id])).toEqual([11])
  })

  it('a malformed key is refused, never ignored', async () => {
    const a = await product('bad-key', { sellingPrice: 10 })
    const r = await confirmed('no', raise('bad-key'))
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('idempotency_key_invalid')
    expect(await selling([a._id])).toEqual([10])
  })
})
