import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { POSSession } from 'db/models'
import { Shop, Z } from './handover-shop'
import { BEFORE, NEXT, until } from './supervised'

/**
 * B52 (FR-20.127): one real API hands over to another, under the real supervisor, with the shop at work. Judged from
 * outside: what its clients were answered, what its printers printed, and what the database was sent, by which process.
 * What two versions of the same package cannot show: `supervised.ts`. What becomes of a handover that is called off:
 * `handover-back.test.ts`.
 *
 * Runs with `LGR_TWO_REAL=1`, in CI after the supervisor and the package are built.
 */
const enabled = process.env.LGR_TWO_REAL === '1'

describe.skipIf(!enabled)('B52: one real API hands over to another (FR-20.127)', () => {
  const shop = new Shop()
  const { server } = shop
  let first = 0
  let second = 0

  beforeAll(() => shop.open(), 300_000)
  afterAll(() => shop.close(), 120_000)

  test('with the shop at work: nothing is refused, nothing printed twice or cut, one API writes at a time, and the new one has all of it', async () => {
    shop.till.sim.latencyMs = 15
    first = await shop.servesAndPrints(BEFORE)
    await shop.contractStepWaits()
    second = await server.standBy()
    const socket = await taskSocket(shop)
    const writes = await server.watchWrites()
    const work = shop.work()
    await Bun.sleep(2000)
    const owed = await shop.owesAZ()
    const asked = Date.now()
    const handed = await server.ask({ do: 'handOver' })
    const took = Date.now() - asked
    expect(handed).toEqual({ ok: true })
    await until('the owed Z to print', () => shop.other.sim.executed.some(c => c.cmd === Z), 20_000)
    await Bun.sleep(3000)
    const { customers, longest, refused } = await work.stop()
    const wrote = await writes.stop()
    const status = await server.status()

    const bridge = shop.till.registered.at(-1)! - shop.till.closed.at(-1)!.at
    console.log(`B52 handover: ${took} ms, hold ${status.handover.holdMs} ms, longest wait ${longest} ms (a page ${Math.max(...work.asked.map(a => a.ms))}, a sale ${Math.max(...work.sold.map(a => a.ms))}); `
      + `${work.asked.length} pages, ${work.saved.length} customers, ${work.sold.length} sales, ${shop.till.receipts.length} receipts; the bridge back after ${bridge} ms; ${wrote.length} writes`)
    expect(refused).toEqual([])
    expect(longest).toBeLessThan(10_000)
    expect(customers.sort()).toEqual(work.saved.map((_, i) => `${customers[0]!.split('-')[0]}-${i + 1}`).sort())
    await shop.everySaleOnce()
    expect(shop.other.sim.executed.filter(c => c.cmd === Z).length).toBe(1)
    expect((await POSSession.findById(owed).lean().exec() as any).zOwed.state).toBe('printed')
    expect(bridge).toBeLessThan(5000)
    expect(shop.till.closed.at(-1)!.code).toBe(1012)
    // A page's own socket is cut, as at any stop of an API, and the next one takes it.
    expect(socket.code()).not.toBe(0)
    ;(await taskSocket(shop)).close()

    // Every write is known to be one's: none of the new API's is before the last of the one before.
    expect(wrote.filter(w => w.pid !== first && w.pid !== second && w.pid !== process.pid)).toEqual([])
    const lastOfFirst = wrote.filter(w => w.pid === first).at(-1)!
    const firstOfSecond = wrote.find(w => w.pid === second)!
    expect(lastOfFirst.at).toBeGreaterThan(asked - 1000)
    expect({ before: lastOfFirst.at <= firstOfSecond.at, lastOfFirst, firstOfSecond }).toMatchObject({ before: true })

    expect(status).toMatchObject({ apiVersion: NEXT, homeVersion: BEFORE, handover: { state: 'done', version: NEXT }, api: { ok: true, pid: second } })
    expect(status.api.schedulers.filter((j: any) => j.state === 'failed_to_start' || j.skippedLease > 0)).toEqual([])
    const leases = await shop.leases()
    expect(Object.keys(leases).length).toBeGreaterThan(5)
    expect(Object.entries(leases).filter(([, l]) => l.pid !== second)).toEqual([])
    expect(await shop.contractStepRan()).toBe(false)
  }, 300_000)

  test('its first ordinary start, the attempt still marked: it serves, takes every job at once, and holds its contract steps', async () => {
    const asked = Date.now()
    await server.cli('restart', 'api')
    const pid = await shop.servesAndPrints(NEXT)
    console.log(`B52 restart: it sold ${Date.now() - asked} ms after the ask`)
    expect([first, second]).not.toContain(pid)
    const taken = await until('it to hold every job', async () => { const l = await shop.leases(); return Object.values(l).every(x => x.pid === pid) && l }, 20_000)
    expect(Object.keys(taken).length).toBeGreaterThan(5)
    expect(await shop.contractStepRan()).toBe(false)
    second = pid
  }, 120_000)

  // Of one that ran long they are taken over at once: `handover-switch.test.ts`. A job that ends its own API would else end
  // the next one at its start, and the next (`instance.rs#SOON`).
  test('ended hard soon after its start: the shop sells again, and its jobs wait for the leases of the process that is gone', async () => {
    const before = await shop.leases()
    process.kill(second, 'SIGKILL')
    const at = Date.now()
    const pid = await shop.servesAndPrints(NEXT)
    console.log(`B52 killed: it sold ${Date.now() - at} ms after; the leases left then, in s: ${JSON.stringify(Object.fromEntries(Object.entries(before).map(([job, l]) => [job, Math.round(l.left / 1000)])))}`)
    expect((await shop.leases()).retention!.pid).toBe(second)
    // The mail's within the minute, the retention's after 18 hours.
    expect(before.outbox!.left).toBeLessThanOrEqual(60_000)
    const { schedulers } = (await server.status()).api
    expect(schedulers.find((j: any) => j.name === 'retention')).toMatchObject({ state: 'running', runs: 0 })
    second = pid
  }, 120_000)

  test('the whole service again, the pointer moved and the mark still there', async () => {
    server.state({ current: NEXT, attempting: true })
    await server.stop()
    const at = Date.now()
    await server.start(NEXT)
    await until('the tills to come back', () => shop.till.registered.at(-1)! > at, 40_000)
    const pid = await shop.servesAndPrints(NEXT)
    expect(await server.status()).toMatchObject({ homeVersion: NEXT, apiVersion: NEXT })
    expect(await shop.contractStepRan()).toBe(false)
    await shop.everySaleOnce()
    expect(pid).not.toBe(second)
  }, 120_000)
})

/** A page's socket: it ends with its API. */
async function taskSocket(shop: Shop) {
  const ws = new WebSocket(`${shop.server.url.replace('http', 'ws')}/ws/tasks`, { headers: shop.server.headers() } as any)
  let code = 0
  let ready = false
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: shop.token }))
  ws.onmessage = e => { ready ||= JSON.parse(String(e.data)).type === 'authenticated' }
  ws.onclose = (e: any) => { code = e.code }
  await until('a page to have its socket', () => ready, 15_000)
  return { code: () => code, close: () => ws.close() }
}
