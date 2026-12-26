import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { PAYMENT, Shop } from './handover-shop'
import { BEFORE, until, type Asked } from './supervised'

/**
 * B52 (FR-20.127): a handover between two real APIs that is called off, at each step where it can be: the version before
 * serves again, sells and prints, and the shop's receipts are whole. With `handover.test.ts`, which goes through.
 */
const enabled = process.env.LGR_TWO_REAL === '1'

/** Whether a process runs, asked of the system. */
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

describe.skipIf(!enabled)('B52: a handover that is called off gives the shop back to the version before (FR-20.127)', () => {
  const shop = new Shop()
  const { server } = shop
  let first = 0

  beforeAll(async () => { await shop.open(); first = await shop.servesAndPrints(BEFORE) }, 300_000)
  afterAll(() => shop.close(), 120_000)
  afterEach(async () => {
    server.state({ current: BEFORE, attempting: false })
    await shop.everySaleOnce()
  })

  /** Called off, and the version before serves: the same process, or another when it was stopped. */
  async function before(off: Asked, standby: number, stopped: boolean) {
    expect(off.ok).toBe(false)
    const at = Date.now()
    const pid = await shop.servesAndPrints(BEFORE)
    console.log(`B52 called off (${off.reason}): it sold ${Date.now() - at} ms after`)
    expect(pid === first).toBe(!stopped)
    first = pid
    await until('the new API to be gone', () => !alive(standby), 60_000)
    const status = await server.status()
    expect(status).toMatchObject({ apiVersion: BEFORE, handover: { state: 'calledOff' } })
    // Its jobs go on: one runs again, under its own lease.
    const outbox = async () => (await server.status()).api.schedulers.find((j: any) => j.name === 'outbox')
    const { lastRunAt } = await outbox()
    await until('its jobs to run again', async () => (await outbox()).lastRunAt !== lastRunAt, 90_000, 500)
  }

  test('in the drain, by a receipt that prints for longer than the drain waits: it is whole, and nothing is stopped', async () => {
    const standby = await server.standBy()
    let paid = false
    let goesOn!: () => void
    const held = new Promise<void>(resolve => { goesOn = resolve })
    shop.till.sim.beforeCommand = cmd => { if (cmd !== PAYMENT) return; paid = true; return held }
    const sale = shop.sell()
    await until('the receipt to reach its payment', () => paid)
    const work = shop.work({ sells: false })
    const off = await server.ask({ do: 'handOver' })
    goesOn()
    shop.till.sim.beforeCommand = null
    // The receipt first, though the ingress counts its sale as a request.
    expect(off).toMatchObject({ fault: 'attempt', kind: null })
    expect(off.held![0]!.what).toBe('fiscal')
    expect((await server.status()).handover.held[0].what).toBe('fiscal')
    expect(await sale).toMatchObject({ status: 200 })
    await before(off, standby, false)
    const { longest, refused } = await work.stop()
    console.log(`B52 called off in the drain: longest wait ${longest} ms`)
    expect(refused).toEqual([])
    expect(longest).toBeLessThan(10_000)
  }, 180_000)

  test('in the drain, by the end of the new API: nothing is stopped', async () => {
    const standby = await server.standBy()
    const { answer, arrives } = shop.onItsWay()
    await Bun.sleep(200)
    const asked = server.ask({ do: 'handOver' })
    await shop.handoverIs('draining')
    process.kill(standby, 'SIGKILL')
    const off = await asked
    arrives()
    expect(await answer).toBe(422)
    expect(off).toMatchObject({ fault: 'attempt', kind: null })
    await before(off, standby, false)
  }, 180_000)

  test('while the API before stops, by the end of the new one: it starts again', async () => {
    const standby = await server.standBy()
    const { answer, arrives } = shop.onItsWay()
    await Bun.sleep(200)
    const asked = server.ask({ do: 'handOver' })
    await shop.handoverIs('draining')
    await Bun.sleep(1000)
    const goesOn = await shop.databaseHolds()
    arrives()
    expect(await answer).toBe(422)
    await shop.handoverIs('stopping')
    process.kill(standby, 'SIGKILL')
    const off = await asked.finally(goesOn)
    expect(off).toMatchObject({ fault: 'attempt', kind: null })
    await before(off, standby, true)
  }, 180_000)
})
