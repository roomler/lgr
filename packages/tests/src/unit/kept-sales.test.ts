/**
 * FR-20.135 (#1281, B50 step 2): where a sale with no answer yet is kept (`web/.../pos/kept-sales.ts`), and whose it is. The shell's
 * half is `desktop/src-tauri/src/kept_sale.rs`; the page is `e2e/till-kept-sale.spec.ts`.
 */
import { describe, expect, it } from 'bun:test'
import { cartOf, createKeptSales, KEPT_PREFIX, sortKept, type KeptSale } from '../../../web/src/modules/invoicing/pos/kept-sales'
import { tillSaleBody } from '../../../web/src/modules/invoicing/pos/till-sale'
import { createIdempotentAction } from 'ui-shared/composables/idempotency'

const cart = [{ productId: 'p1', name: 'Чаша', quantity: 2, unitPrice: 10, taxRate: 20, discount: 5 }, { productId: 'p2', name: 'B', quantity: 1, unitPrice: 0.99, taxRate: 9 }]
const sale = (n: number, over: Partial<KeptSale> = {}): KeptSale => ({ v: 1, key: String(n).padStart(32, '0'), at: n, orgId: 'o1', cashierId: 'c1', sessionId: 's1', body: tillSaleBody(cart, 'card'), ...over })

function storage(full = false) {
  const held = new Map<string, string>()
  return {
    held,
    get length() { return held.size },
    key: (i: number) => [...held.keys()][i] ?? null,
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => { if (full) throw new Error('QuotaExceededError'); held.set(k, v) },
    removeItem: (k: string) => { held.delete(k) },
  }
}
/** LGR Desktop's proxy. `disk`: whether it takes a sale. */
function shell(disk = { ok: true }) {
  const held = new Map<string, any>()
  const asked: string[] = []
  const ask = async (path: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${path.replace(/[0-9a-f]{32}$/, 'KEY')}`)
    const key = path.split('/')[3]
    if (!init?.method) return Response.json({ kept: [...held.values()] })
    if (!disk.ok) return Response.json({ code: 'not_kept' }, { status: 507 })
    if (init.method === 'PUT') held.set(key, JSON.parse(String(init.body)))
    else held.delete(key)
    return Response.json({})
  }
  return { held, asked, ask }
}

describe('where it is kept', () => {
  it('in a browser: the page\'s storage, for the next page, until its answer', async () => {
    const s = storage()
    expect(await createKeptSales({ storage: s, shell: null }).keep(sale(1))).toBe(true)
    const next = createKeptSales({ storage: s, shell: null })
    expect(await next.all()).toEqual([sale(1)])
    await next.drop(sale(1).key)
    expect([await next.all(), s.held.size]).toEqual([[], 0])
  })

  it('behind a shop\'s server: the shell alone, whatever address the next page has', async () => {
    const [d, s] = [shell(), storage()]
    const page = createKeptSales({ storage: s, shell: d.ask })
    await page.all()
    expect(await page.keep(sale(1))).toBe(true)
    expect([d.held.size, s.held.size]).toEqual([1, 0])
    const next = createKeptSales({ storage: storage(), shell: d.ask })
    expect(await next.all()).toEqual([sale(1)])
    await next.drop(sale(1).key)
    expect(d.held.size).toBe(0)
  })

  it('an older shell, which sends the question on to the server: the page\'s storage, and it is asked nothing more', async () => {
    for (const answer of [() => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }), () => Response.json({ message: 'Not found' }, { status: 404 }), () => { throw new Error('down') }]) {
      let asked = 0
      const s = storage()
      const page = createKeptSales({ storage: s, shell: async () => { asked++; return answer() } })
      expect(await page.all()).toEqual([])
      expect(await page.keep(sale(1))).toBe(true)
      await page.drop(sale(2).key)
      expect([asked, s.held.size]).toEqual([1, 1])
    }
  })

  it('a shell updated since: what the older one left in the page\'s storage is found, and each once', async () => {
    const [d, s] = [shell(), storage()]
    await createKeptSales({ storage: s, shell: null }).keep(sale(2))
    d.held.set(sale(1).key, sale(1)).set(sale(2).key, sale(2))
    const page = createKeptSales({ storage: s, shell: d.ask })
    expect((await page.all()).map(k => k.at)).toEqual([1, 2])
    await page.drop(sale(2).key)
    expect([d.held.size, s.held.size]).toEqual([1, 0])
  })

  it('a full disk: the page\'s storage, then nowhere, and it says so', async () => {
    const disk = { ok: false }
    const s = storage()
    const page = createKeptSales({ storage: s, shell: shell(disk).ask })
    await page.all()
    expect(await page.keep(sale(1))).toBe(true)
    expect(s.held.size).toBe(1)
    const none = createKeptSales({ storage: storage(true), shell: shell(disk).ask })
    await none.all()
    expect(await none.keep(sale(1))).toBe(false)
    expect(await createKeptSales({ storage: null, shell: null }).keep(sale(1))).toBe(false)
  })

  it('what it cannot read it neither shows nor removes', async () => {
    const s = storage()
    s.held.set(`${KEPT_PREFIX}x`, '{').set(`${KEPT_PREFIX}y`, JSON.stringify({ v: 2, key: 'y' })).set('lgr_locale', 'bg')
    expect(await createKeptSales({ storage: s, shell: null }).all()).toEqual([])
    expect(s.held.size).toBe(3)
  })
})

describe('whose it is', () => {
  const till = { orgId: 'o1', cashierId: 'c1', sessionId: 's1' }
  it('this cashier\'s in the open session is the basket, the oldest first; the rest are said', () => {
    const all = [sale(1, { sessionId: 's0' }), sale(2), sale(3), sale(4, { cashierId: 'c2' }), sale(5, { orgId: 'o2' })]
    const { here, mine, others } = sortKept(all, till)
    expect([here?.at, mine.map(s => s.at), others.map(s => s.at)]).toEqual([2, [1, 3], [4]])
  })
  it('with no session read, or nobody known, nothing is a basket', () => {
    expect(sortKept([sale(1)], { ...till, sessionId: undefined })).toEqual({ here: null, mine: [sale(1)], others: [] })
    expect(sortKept([sale(1)], { ...till, cashierId: null })).toEqual({ here: null, mine: [], others: [sale(1)] })
    expect(sortKept([sale(1)], {})).toEqual({ here: null, mine: [], others: [] })
  })
})

describe('the next press of it', () => {
  it('sends the key and the body of the first, and an answer that says only "not run" does not end it', () => {
    const kept: KeptSale = JSON.parse(JSON.stringify(sale(1)))
    const attempt = createIdempotentAction()
    attempt.resume(kept.body, kept.key)
    expect(attempt.headers(kept.body)['Idempotency-Key']).toBe(kept.key)
    expect(attempt.settle({ response: { status: 503, data: { code: 'server_updating' } } })).toBe(true)
    expect(attempt.headers(kept.body)['Idempotency-Key']).toBe(kept.key)
    expect(attempt.settle({ response: { status: 400, headers: { 'idempotency-key-read': '1' } } })).toBe(false)
    expect(attempt.headers(kept.body)['Idempotency-Key']).not.toBe(kept.key)
  })
  it('its basket is the one that was sent', () => {
    expect(cartOf(sale(1))).toEqual(cart)
    expect(tillSaleBody(cartOf(sale(1)), 'card')).toEqual(sale(1).body)
  })
})
