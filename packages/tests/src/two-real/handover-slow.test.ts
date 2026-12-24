import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Shop } from './handover-shop'
import { BEFORE, NEXT, type Asked } from './supervised'

/**
 * B52 (FR-20.127): a handover between two real APIs whose database takes no write for a while. The API before cannot give
 * back what it holds and is ended hard; the new one's word that it serves comes late, or not in its 30 s.
 */
const enabled = process.env.LGR_TWO_REAL === '1'
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

describe.skipIf(!enabled)('B52: a handover whose new API is slow to serve (FR-20.127)', () => {
  const shop = new Shop()
  const { server } = shop
  let first = 0

  beforeAll(async () => { await shop.open(); first = await shop.servesAndPrints(BEFORE) }, 300_000)
  afterAll(() => shop.close(), 120_000)

  /** Hands over, the database held from the drain on. Its answer to come, and what lets the database go. */
  async function handsOverOnAHeldDatabase(): Promise<{ standby: number; asked: Promise<Asked>; goesOn: () => Promise<void> }> {
    const standby = await server.standBy()
    const { answer, arrives } = shop.onItsWay()
    await Bun.sleep(200)
    const asked = server.ask({ do: 'handOver' })
    await shop.handoverIs('draining')
    // What ran when the schedulers were paused ends.
    await Bun.sleep(1000)
    const goesOn = await shop.databaseHolds()
    arrives()
    expect(await answer).toBe(422)
    await shop.handoverIs('serving')
    expect(alive(first)).toBe(false)
    return { standby, asked, goesOn }
  }

  test('no word in 30 s: it is ended, and the version before serves again', async () => {
    const { standby, asked, goesOn } = await handsOverOnAHeldDatabase()
    const told = Date.now()
    await shop.handoverIs('calledOff').finally(goesOn)
    const off = await asked
    console.log(`B52 silent: called off ${Date.now() - told} ms after the word (${off.reason})`)
    expect(off).toMatchObject({ ok: false, fault: 'attempt', kind: 'silent' })
    expect(alive(standby)).toBe(false)
    const at = Date.now()
    first = await shop.servesAndPrints(BEFORE)
    console.log(`B52 silent: it sold ${Date.now() - at} ms after`)
    server.state({ current: BEFORE, attempting: false })
    await shop.everySaleOnce()
  }, 180_000)

  test('it exits after it was told to serve: the version before serves again, with every job', async () => {
    const { standby, asked, goesOn } = await handsOverOnAHeldDatabase()
    process.kill(standby, 'SIGKILL')
    const off = await asked.finally(goesOn)
    expect(off).toMatchObject({ ok: false, fault: 'attempt', kind: 'exit' })
    const at = Date.now()
    first = await shop.servesAndPrints(BEFORE)
    console.log(`B52 exit after the word: it sold ${Date.now() - at} ms after (${off.reason})`)
    await shop.jobsAreTakenBy(first)
    server.state({ current: BEFORE, attempting: false })
    await shop.everySaleOnce()
  }, 180_000)

  test('its word comes near the 30 s: it serves, sells and prints', async () => {
    const { standby, asked, goesOn } = await handsOverOnAHeldDatabase()
    const told = Date.now()
    await Bun.sleep(26_000)
    await goesOn()
    const handed = await asked
    console.log(`B52 late: handed over ${Date.now() - told} ms after the word`)
    expect(handed).toEqual({ ok: true })
    expect(await shop.servesAndPrints(NEXT)).toBe(standby)
    await shop.everySaleOnce()
    console.log(`B52 late: it sold ${Date.now() - told} ms after the word`)
    await shop.jobsAreTakenBy(standby)
  }, 180_000)
})
