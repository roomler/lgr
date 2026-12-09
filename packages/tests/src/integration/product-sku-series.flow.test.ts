import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'

import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Product, Sequence, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { setDisplayPrefix } from 'services/biz/sequence.service'
import { PRODUCT_SKU_KEY, allocateSku, createWithNextSku, peekNextSku } from 'services/biz/product-sku.service'
import { getRepos } from 'services/context'
import { captureRejection } from '../helpers/capture-rejection'
import { createQuickProduct } from 'services/biz/quick-product.service'
import { createMissingProducts } from 'services/biz/doc-import/persist-movement'

/**
 * The product SKU series (owner, 2026-12-09): an article created without a SKU gets the next one of its org's series,
 * `<prefix>-<number>`, no year, from ONE atomic counter that every door shares (the product form and its route, the
 * inline "+ new product" of a document line, the import). The counter is seeded once, from the highest numeric SKU
 * the org already carries under the series' prefix, so an org with thousands of articles goes on after them. The
 * prefix is configured on the sequences page like every other series'.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

let n = 0
/** An org whose catalog already carries these SKUs, and an admin of it on the API. */
async function world(skus: string[] = [], slug = `sku-series-${++n}`) {
  const org = await createTestOrg({ slug } as any)
  const orgId = String(org._id)
  if (skus.length) {
    await Product.insertMany(skus.map(sku => ({
      orgId: org._id, sku, name: `Article ${sku}`, category: 'General', type: 'goods', unit: 'pcs', isActive: true,
    })))
  }
  const person = await createTestUser(org._id, { role: 'admin', username: `admin-${n}`, email: `admin@${slug}.test` } as any)
  const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(person._id).exec())!))
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    let json: any = null
    try { json = await res.json() } catch { /* not json */ }
    return { status: res.status, json }
  }
  let made = 0
  /** `POST /warehouse/product`, as the form sends it: without a SKU unless one is given. */
  const create = async (extra: Record<string, unknown> = {}) => {
    const res = await call('POST', '/warehouse/product', { name: `New article ${++made}`, category: 'General', type: 'goods', unit: 'pcs', ...extra })
    expect(res.status).toBe(200)
    return res.json.product.sku as string
  }
  const counter = async () => (await Sequence.findOne({ orgId: org._id, prefix: PRODUCT_SKU_KEY, year: 0 }).lean().exec()) as any
  const skuRow = async () => (await call('GET', '/invoicing/sequences')).json.sequences.find((r: any) => r.prefix === PRODUCT_SKU_KEY)
  return { org, orgId, call, create, counter, skuRow }
}

const series = (prefix: string, from: number, to: number, pad = 5) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${String(from + i).padStart(pad, '0')}`)

describe('the counter is seeded once, from the SKUs the org already has', () => {
  it('goes on after the highest five-digit SKU, in five digits', async () => {
    const w = await world(series('PZ', 1, 12))
    expect(await w.counter()).toBeNull()
    expect(await w.create()).toBe('PZ-00013')
    // Seeded, and what it was seeded with is kept: the width and the prefix the org's SKUs carry.
    expect(await w.counter()).toMatchObject({ lastNumber: 13, padLength: 5, displayPrefix: 'PZ' })
    expect(await w.create()).toBe('PZ-00014')
  })

  it('reads the numbers as numbers: PZ-1000 is above PZ-999, though it sorts below it as text', async () => {
    const w = await world(['PZ-998', 'PZ-999', 'PZ-1000'])
    expect(await allocateSku(w.orgId)).toBe('PZ-1001')
  })

  it('is not seeded again: the SKUs typed by hand later are skipped, the counter is not moved to them', async () => {
    const w = await world(series('PZ', 1, 3))
    expect(await allocateSku(w.orgId)).toBe('PZ-00004')
    await Product.create({ orgId: w.org._id, sku: 'PZ-00090', name: 'Typed ahead', category: 'General', type: 'goods', unit: 'pcs' })
    expect(await allocateSku(w.orgId)).toBe('PZ-00005')
  })

  it('takes the prefix most of the SKUs carry, and its width: test leftovers do not decide it', async () => {
    // A demo org: PRD-0001.. plus a few odd ones. `ZZZ-9` sorts highest as text, the stamp is the highest number.
    const w = await world([...series('PRD', 1, 5, 4), 'ZZZ-9', 'E2E-PF-1733712345678', 'free text'])
    expect((await peekNextSku(w.orgId)).next).toBe('PRD-0006')
    expect(await allocateSku(w.orgId)).toBe('PRD-0006')
  })

  it('a timestamp or a barcode under the prefix is not a running number', async () => {
    const w = await world([...series('PZ', 1, 3), 'PZ-1733712345678', 'PZ-3800123456789'])
    expect(await allocateSku(w.orgId)).toBe('PZ-00004')
  })

  it('an org with no SKUs yet starts at one, under a prefix made of its slug, five digits', async () => {
    const w = await world([], 'sku-shop')
    expect(await allocateSku(w.orgId)).toBe('SKUSHOP-00001')
  })
})

describe('the prefix is configured on the sequences page', () => {
  it('lists the series in a group of its own, no year, where it stands before anything was drawn', async () => {
    const w = await world(series('PZ', 1, 12))
    expect(await w.skuRow()).toMatchObject({
      group: 'product', variant: 'issued', displayPrefix: 'PZ', padLength: 5, lastNumber: 12,
      yearless: true, mayBeContinuous: false, continuous: false,
    })
    // Looking is not drawing: nothing was written.
    expect(await w.counter()).toBeNull()
  })

  it('a prefix set before the first SKU writes them differently: the number goes on after the org\'s, as when set later', async () => {
    const w = await world(series('PZ', 1, 12))
    const put = await w.call('PUT', `/invoicing/sequences/${PRODUCT_SKU_KEY}`, { displayPrefix: 'ART' })
    expect([put.status, put.json?.displayPrefix]).toEqual([200, 'ART'])
    expect(await w.skuRow()).toMatchObject({ displayPrefix: 'ART', lastNumber: 12, padLength: 5 })
    expect(await w.create()).toBe('ART-00013')
    expect(await Product.countDocuments({ orgId: w.org._id, sku: /^PZ-/ }).exec()).toBe(12)
  })

  it('a configured prefix whose own SKUs run higher goes on after them', async () => {
    const w = await world([...series('PZ', 1, 12), 'ART-00500'])
    expect((await w.call('PUT', `/invoicing/sequences/${PRODUCT_SKU_KEY}`, { displayPrefix: 'ART' })).status).toBe(200)
    expect(await w.create()).toBe('ART-00501')
  })

  it('a prefix changed later applies to the SKUs from then on: the number goes on', async () => {
    const w = await world(series('PZ', 1, 12))
    expect(await w.create()).toBe('PZ-00013')
    expect((await w.call('PUT', `/invoicing/sequences/${PRODUCT_SKU_KEY}`, { displayPrefix: 'ART' })).status).toBe(200)
    expect(await w.skuRow()).toMatchObject({ displayPrefix: 'ART', lastNumber: 13 })
    expect(await w.create()).toBe('ART-00014')
    expect(await Product.exists({ orgId: w.org._id, sku: 'PZ-00013' }).exec()).toBeTruthy()
  })

  it('is never numbered per year, and the page says so', async () => {
    const w = await world()
    const res = await w.call('PUT', `/invoicing/sequences/${PRODUCT_SKU_KEY}`, { continuous: true })
    expect([res.status, res.json?.code]).toEqual([422, 'not_continuous_series'])
  })

  it('the override is the same mechanism as every series: the counter key carries it', async () => {
    const w = await world(series('PZ', 1, 2))
    await setDisplayPrefix(w.orgId, PRODUCT_SKU_KEY, 'KOD')
    expect(await allocateSku(w.orgId)).toBe('KOD-00003')
  })
})

describe('one counter for every door', () => {
  it('ten creates at once through the route: ten SKUs, each its own, none skipped', async () => {
    const w = await world(series('PZ', 1, 12))
    const skus = await Promise.all(Array.from({ length: 10 }, () => w.create()))
    expect([...skus].sort()).toEqual(series('PZ', 13, 22))
    expect((await w.counter()).lastNumber).toBe(22)
  }, 60_000)

  it('a SKU typed by hand ahead of the counter is skipped, never refused', async () => {
    const w = await world(series('PZ', 1, 12))
    expect(await w.create()).toBe('PZ-00013')
    // Typed by hand: they draw no number, and the counter is not moved to them.
    expect(await w.create({ sku: 'PZ-00014' })).toBe('PZ-00014')
    expect(await w.create({ sku: 'PZ-00016' })).toBe('PZ-00016')
    expect((await w.counter()).lastNumber).toBe(13)
    expect(await w.create()).toBe('PZ-00015')
    expect(await w.create()).toBe('PZ-00017')
    // A blank SKU is no SKU.
    expect(await w.create({ sku: '  ' })).toBe('PZ-00018')
    // A run longer than one read's window (a script that numbered on its own): the first free number after it.
    await Product.insertMany(series('PZ', 19, 60).map(sku => ({ orgId: w.org._id, sku, name: `Scripted ${sku}`, category: 'General', type: 'goods', unit: 'pcs' })))
    expect(await w.create()).toBe('PZ-00061')
  })

  it('a SKU taken between its draw and the write: the next one is drawn, through the model and the repository alike', async () => {
    const w = await world(series('PZ', 1, 12))
    const article = (sku: string) => ({ orgId: w.org._id, sku, name: `Article ${sku}`, category: 'General', type: 'goods', unit: 'pcs' })
    // Someone types the SKU this create drew, a moment before it writes.
    const typedFirst = (write: (sku: string) => Promise<any>) => {
      let first = true
      return async (sku: string) => {
        if (first) { first = false; await Product.create(article(sku)) }
        return write(sku)
      }
    }
    const viaModel: any = await createWithNextSku(w.orgId, typedFirst(sku => Product.create(article(sku))))
    expect(viaModel.sku).toBe('PZ-00014')
    const viaRepo: any = await createWithNextSku(w.orgId, typedFirst(sku => getRepos().products.create(article(sku) as any)))
    expect(viaRepo.sku).toBe('PZ-00016')
    // Another fault is no reason to draw again: it is the caller's.
    let calls = 0
    const err = await captureRejection(createWithNextSku(w.orgId, async () => { calls++; throw new Error('the article is refused') }))
    expect([String(err?.message), calls]).toEqual(['the article is refused', 1])
  })

  it('the inline new product of a document line and the import take the same series', async () => {
    const w = await world(series('PZ', 1, 12))
    expect(await w.create()).toBe('PZ-00013')
    const quick = await createQuickProduct(w.orgId, { id: String(w.org.ownerId) }, { name: 'Шайба М10', purchasePrice: 1 })
    expect(quick.sku).toBe('PZ-00014')
    const [imported] = await createMissingProducts(w.orgId, [{ name: 'Болт М12', cost: 2, selling: 3, unit: 'pcs', tiers: {} } as any])
    expect([imported.created, imported.sku]).toEqual([true, 'PZ-00015'])
    // And a prefix configured on the page reaches both.
    await setDisplayPrefix(w.orgId, PRODUCT_SKU_KEY, 'ART')
    expect((await createQuickProduct(w.orgId, { id: String(w.org.ownerId) }, { name: 'Гайка М8' })).sku).toBe('ART-00016')
    const [next] = await createMissingProducts(w.orgId, [{ name: 'Винт М6', cost: 1, unit: 'pcs', tiers: {} } as any])
    expect(next.sku).toBe('ART-00017')
  })
})

describe('the form shows the next SKU before it is drawn', () => {
  it('a look draws nothing, and the create gives what it showed', async () => {
    const w = await world(series('PZ', 1, 12))
    const peek = await w.call('GET', '/warehouse/product/next-sku')
    expect([peek.status, peek.json]).toEqual([200, { next: 'PZ-00013', prefix: 'PZ', pad: 5, counter: 12 }])
    expect((await w.call('GET', '/warehouse/product/next-sku')).json.next).toBe('PZ-00013')
    expect(await w.counter()).toBeNull()
    expect(await w.create()).toBe(peek.json.next)
    expect((await peekNextSku(w.orgId)).next).toBe('PZ-00014')
    expect((await peekNextSku(w.orgId)).next).toBe('PZ-00014')
    expect((await w.counter()).lastNumber).toBe(13)
  })

  it('shows the number after a SKU typed ahead, as the create will give', async () => {
    const w = await world(series('PZ', 1, 12))
    await w.create({ sku: 'PZ-00013' })
    expect((await peekNextSku(w.orgId)).next).toBe('PZ-00014')
    expect(await w.create()).toBe('PZ-00014')
  })
})
