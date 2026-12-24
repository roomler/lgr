import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Shop } from './handover-shop'
import { BEFORE, NEXT } from './supervised'

/** B52 (FR-20.127): as `handover-slow.test.ts`, and the new API's word that it serves comes just in time. A file of its own: it waits 26 s. */
const enabled = process.env.LGR_TWO_REAL === '1'

describe.skipIf(!enabled)('B52: a handover whose new API says late that it serves (FR-20.127)', () => {
  const shop = new Shop()
  const { server } = shop

  beforeAll(() => shop.open(), 300_000)
  afterAll(() => shop.close(), 120_000)

  test('its word comes near the 30 s: it serves, sells and prints', async () => {
    const { standby, asked, goesOn } = await shop.handsOverOnAHeldDatabase(await shop.servesAndPrints(BEFORE))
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
