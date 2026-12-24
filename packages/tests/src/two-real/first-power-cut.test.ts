import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Shop } from './handover-shop'
import { BEFORE, until } from './supervised'

/**
 * B52 (FR-20.127): the ordinary power cut, of a server that has only ever started once. No handover and no end of an API has
 * written the file of the names before it (`instance.rs`): the one name in it is that of the API that has run long.
 */
const enabled = process.env.LGR_TWO_REAL === '1'

describe.skipIf(!enabled)('B52: a power cut on a server\'s first start (FR-20.127)', () => {
  const shop = new Shop({ soonMs: 1 })
  const { server } = shop
  const file = join(server.data, 'state', 'apis')

  beforeAll(async () => { await shop.open(); await shop.servesAndPrints(BEFORE) }, 300_000)
  afterAll(() => shop.close(), 120_000)

  /** What of the file is left when the power goes. */
  async function cut(left: (names: Buffer) => Buffer = names => names): Promise<number> {
    await server.powerCut()
    writeFileSync(file, left(readFileSync(file)))
    const at = Date.now()
    await server.start(BEFORE)
    await until('the tills to come back', () => shop.till.registered.at(-1)! > at, 40_000)
    return shop.servesAndPrints(BEFORE)
  }

  test('the next start has every job at once', async () => {
    expect(existsSync(file) && readFileSync(file, 'utf8')).toMatch(/^[0-9a-f]{32}$/)
    await shop.jobsAreTakenBy(await cut())
    await shop.everySaleOnce()
  }, 180_000)

  test('and with its name torn by the cut the leases lapse as before, and the shop sells', async () => {
    const pid = await cut(names => names.subarray(0, -7))
    const { retention } = await shop.leases()
    expect(retention!.pid).not.toBe(pid)
    expect(retention!.left).toBeGreaterThan(3_600_000)
    await shop.everySaleOnce()
  }, 180_000)
})
