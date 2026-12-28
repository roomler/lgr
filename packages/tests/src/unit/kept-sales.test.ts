/**
 * FR-20.135 (#1281, B50 step 2): where a sale with no answer yet is kept (`web/.../pos/kept-sales.ts`), and whose it is. The shell's
 * half is `desktop/src-tauri/src/kept_sale.rs`; the page is `e2e/till-kept-sale.spec.ts`.
 */
import { describe, expect, it } from 'bun:test'
import { cartOf, createKeptSales, KEPT_PREFIX, sortKept, type KeptSale } from '../../../web/src/modules/invoicing/pos/kept-sales'
import { tillSaleBody } from '../../../web/src/modules/invoicing/pos/till-sale'
import { createIdempotentAction, isOutcomeUnknown } from 'ui-shared/composables/idempotency'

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
/** LGR Desktop's proxy. `disk`: whether it takes a sale, and gives one up; what of it cannot be read. */
function shell(disk: { ok: boolean; unreadable?: string[] } = { ok: true }) {
  const held = new Map<string, any>()
  const asked: string[] = []
  const ask = async (path: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${path.replace(/[0-9a-f]{32}/, 'KEY')}`)
    const key = path.split('/')[3]
    if (!init?.method) return Response.json({ kept: [...held.values()], unreadable: disk.unreadable ?? [] })
    if (!disk.ok) return Response.json({ code: 'not_kept' }, { status: 507 })
    if (init.method === 'POST') disk.unreadable = disk.unreadable?.filter(k => k !== key)
    else if (init.method === 'PUT') held.set(key, JSON.parse(String(init.body)))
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
    expect(await next.all()).toEqual({ sales: [sale(1)], unreadable: [], heard: true })
    await next.drop(sale(1).key)
    expect([(await next.all()).sales, s.held.size]).toEqual([[], 0])
  })

  it('behind a shop\'s server: the shell alone, whatever address the next page has', async () => {
    const [d, s] = [shell(), storage()]
    const page = createKeptSales({ storage: s, shell: d.ask })
    await page.all()
    expect(await page.keep(sale(1))).toBe(true)
    expect([d.held.size, s.held.size]).toEqual([1, 0])
    const next = createKeptSales({ storage: storage(), shell: d.ask })
    expect(await next.all()).toEqual({ sales: [sale(1)], unreadable: [], heard: true })
    await next.drop(sale(1).key)
    expect(d.held.size).toBe(0)
  })

  it('an older shell, which sends the question on to the server: the page\'s storage, and it is asked nothing more', async () => {
    for (const answer of [() => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }), () => Response.json({ message: 'Not found' }, { status: 404 })]) {
      let asked = 0
      const s = storage()
      const page = createKeptSales({ storage: s, shell: async () => { asked++; return answer() } })
      expect(await page.all()).toEqual({ sales: [], unreadable: [], heard: true })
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
    expect((await page.all()).sales.map(k => k.at)).toEqual([1, 2])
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

  it('a shell that does not answer in time is not one that keeps nothing: it is asked again, and then heard', async () => {
    const d = shell()
    d.held.set(sale(1).key, sale(1))
    let slow = true
    const page = createKeptSales({ storage: storage(), shell: async (path, init) => { if (slow) throw new DOMException('late', 'TimeoutError'); return d.ask(path, init) } })
    expect(await page.all()).toEqual({ sales: [], unreadable: [], heard: false })
    slow = false
    expect(await page.all(true)).toEqual({ sales: [sale(1)], unreadable: [], heard: true })
  })

  it('what it cannot read is named, hides no other, and is put aside where it lies once a person has looked', async () => {
    const s = storage()
    s.held.set(`${KEPT_PREFIX}x`, '{').set(`${KEPT_PREFIX}y`, JSON.stringify({ v: 2, key: 'y' })).set('lgr_locale', 'bg')
    const page = createKeptSales({ storage: s, shell: null })
    await page.keep(sale(1))
    expect(await page.all()).toEqual({ sales: [sale(1)], unreadable: ['x', 'y'], heard: true })
    await page.putAside('x')
    expect((await page.all()).unreadable).toEqual(['y'])
    expect([...s.held.values()]).toContain('{')

    const bad = sale(7).key
    const d = shell({ ok: true, unreadable: [bad] })
    d.held.set(sale(1).key, sale(1))
    const behind = createKeptSales({ storage: storage(), shell: d.ask })
    expect(await behind.all()).toEqual({ sales: [sale(1)], unreadable: [bad], heard: true })
    await behind.putAside(bad)
    expect([d.asked.at(-1), (await behind.all()).unreadable]).toEqual(['POST /__lgr/kept-sale/KEY/aside', []])
    // Its whole directory: not "nothing is kept".
    const blind = createKeptSales({ storage: storage(), shell: async () => Response.json({ code: 'not_kept' }, { status: 507 }) })
    expect((await blind.all()).unreadable).toEqual([''])
  })
})

describe('a sale that ended', () => {
  const sleep = async () => {}
  it('⚠ and that the shell does not give up is never offered again: not by this page, nor by the next one', async () => {
    const disk = { ok: true }
    const [d, s] = [shell(disk), storage()]
    const page = createKeptSales({ storage: s, shell: d.ask, sleep })
    await page.all()
    await page.keep(sale(1))
    disk.ok = false
    expect(await page.drop(sale(1).key)).toBe(true)
    expect([d.held.size, d.asked.filter(a => a.startsWith('DELETE')).length]).toEqual([1, 3])
    expect((await page.all()).sales).toEqual([])
    // The next page of this address goes by the mark, and asks for the removal again.
    disk.ok = true
    const next = createKeptSales({ storage: s, shell: d.ask, sleep })
    expect((await next.all()).sales).toEqual([])
    await new Promise(r => setTimeout(r, 0))
    expect([d.held.size, s.held.size]).toEqual([0, 0])
  })
  it('a removal refused once is asked for again', async () => {
    const d = shell()
    let refusals = 1
    const page = createKeptSales({ storage: storage(), shell: async (path, init) => (init?.method === 'DELETE' && refusals-- > 0 ? Response.json({ code: 'not_kept' }, { status: 507 }) : d.ask(path, init)), sleep })
    await page.all()
    await page.keep(sale(1))
    expect(await page.drop(sale(1).key)).toBe(true)
    expect(d.held.size).toBe(0)
  })
  it('one that can be neither removed nor marked is said, and this page knows it all the same', async () => {
    const disk = { ok: true }
    const d = shell(disk)
    const page = createKeptSales({ storage: storage(true), shell: d.ask, sleep })
    await page.all()
    await page.keep(sale(1))
    disk.ok = false
    expect(await page.drop(sale(1).key)).toBe(false)
    expect((await page.all()).sales).toEqual([])
  })
})

describe('a full disk (#1721)', () => {
  const sleep = async () => {}
  it('a sale nothing took leaves nothing to take away: no alarm, and the shell is asked for no removal', async () => {
    for (const full of [true, false]) {
      const d = shell({ ok: false })
      const s = storage(full)
      const page = createKeptSales({ storage: s, shell: d.ask, sleep })
      await page.all()
      expect(await page.keep(sale(1))).toBe(!full)
      expect(await page.drop(sale(1).key)).toBe(true)
      expect([d.asked.filter(a => a.startsWith('DELETE')), s.held.size]).toEqual([[], 0])
    }
  })
  it('⚠ one the shell took and could not say so in time is taken away from both', async () => {
    const [d, s] = [shell(), storage()]
    const page = createKeptSales({ storage: s, sleep, shell: async (path, init) => {
      const said = await d.ask(path, init)
      if (init?.method === 'PUT') throw new DOMException('late', 'TimeoutError')
      return said
    } })
    await page.all()
    expect(await page.keep(sale(1))).toBe(true)
    expect([d.held.size, s.held.size]).toEqual([1, 1])
    expect(await page.drop(sale(1).key)).toBe(true)
    expect([d.held.size, s.held.size]).toEqual([0, 0])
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

describe('a first answer of 500 (the review of FR-20.134)', () => {
  const answer = (headers = {}) => ({ response: { status: 500, headers, data: {} } })
  it('⚠ which its route did not give itself says nothing of the sale: the key stays for the next press', () => {
    const attempt = createIdempotentAction()
    const key = attempt.headers('basket')['Idempotency-Key']
    expect(attempt.settle(answer())).toBe(true)
    expect(attempt.headers('basket')['Idempotency-Key']).toBe(key)
    expect(isOutcomeUnknown({ ...answer(), config: { headers: { 'Idempotency-Key': key } } })).toBe(true)
  })
  it('its route\'s own is final, and one to a request with no key is an error as ever', () => {
    const attempt = createIdempotentAction()
    attempt.headers('basket')
    expect(attempt.settle(answer({ 'idempotency-key-read': '1' }))).toBe(false)
    expect(isOutcomeUnknown({ ...answer(), config: { headers: {} } })).toBe(false)
  })
})
