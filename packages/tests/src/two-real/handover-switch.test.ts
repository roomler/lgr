import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Shop } from './handover-shop'
import { BEFORE, NEXT, until } from './supervised'

/**
 * B52 (FR-20.127): what ends while one real API hands over to another. Between the word of the new one and the switch
 * is a moment, which the asker makes 3 s long (`two_real.rs`). From the word on nothing calls the handover off but a stop of the
 * server, which waits for the switch: the pointer then says which version serves.
 */
const enabled = process.env.LGR_TWO_REAL === '1'

describe.skipIf(!enabled)('B52: the end of an API, or of the server, while it is switched to (FR-20.127)', () => {
  // An API that is ended here is one that ran long: what it held is taken over (`instance.rs#SOON`).
  const shop = new Shop({ soonMs: 1 })
  const { server } = shop

  beforeAll(async () => { await shop.open(); await shop.servesAndPrints(BEFORE) }, 300_000)
  afterAll(() => shop.close(), 120_000)

  /** The service stops and starts: the version of its pointer, which no handover here has moved. */
  async function startsAgain(): Promise<number> {
    await server.stop()
    const at = Date.now()
    await server.start(BEFORE)
    await until('the tills to come back', () => shop.till.registered.at(-1)! > at, 40_000)
    return shop.servesAndPrints(BEFORE)
  }

  test('a stop of the server: the service starts the version before, by its pointer, and it sells and prints', async () => {
    await server.standBy()
    const asked = server.ask({ do: 'handOver', waits: 3000 }).catch(() => null)
    await shop.handoverIs('switching')
    const pid = await startsAgain()
    expect(await server.status()).toMatchObject({ homeVersion: BEFORE, apiVersion: BEFORE })
    await shop.jobsAreTakenBy(pid)
    await shop.everySaleOnce()
    void asked
    server.state({ current: BEFORE, attempting: false })
  }, 180_000)

  test('the end of the new API: it is switched to, and started again as the API that serves', async () => {
    const standby = await server.standBy()
    const asked = server.ask({ do: 'handOver', waits: 3000 })
    await shop.handoverIs('switching')
    process.kill(standby, 'SIGKILL')
    expect(await asked).toEqual({ ok: true })
    const at = Date.now()
    const pid = await shop.servesAndPrints(NEXT)
    console.log(`B52 ended in the switch: it sold ${Date.now() - at} ms after`)
    expect(pid).not.toBe(standby)
    await shop.jobsAreTakenBy(pid)
    await shop.everySaleOnce()
  }, 180_000)

  test('the end of the API before, in the drain: the new one is told so with the word, has its jobs at once, and a sale waits for its till', async () => {
    const first = await startsAgain()
    server.state({ current: BEFORE, attempting: false })
    const standby = await server.standBy()
    shop.till.staysAway()
    const { answer } = shop.onItsWay()
    await Bun.sleep(200)
    const asked = server.ask({ do: 'handOver' })
    await shop.handoverIs('draining')
    process.kill(first, 'SIGKILL')
    expect(await asked).toEqual({ ok: true })
    await shop.sellsBeforeItsTillIsBack(first)
    expect(await shop.servesAndPrints(NEXT)).toBe(standby)
    await shop.jobsAreTakenBy(standby)
    await shop.everySaleOnce()
    // Cut with the API it was on its way to.
    expect(await answer.catch(() => 502)).not.toBe(200)
  }, 180_000)

  test('a power cut: the next start has every job at once, though nobody read the end of its API', async () => {
    const held = (await shop.leases()).retention!
    expect(held.left).toBeGreaterThan(3_600_000)
    await server.powerCut()
    const at = Date.now()
    await server.start(BEFORE)
    await until('the tills to come back', () => shop.till.registered.at(-1)! > at, 40_000)
    const pid = await shop.servesAndPrints(BEFORE)
    expect(pid).not.toBe(held.pid)
    await shop.jobsAreTakenBy(pid)
    await shop.everySaleOnce()
  }, 180_000)
})
