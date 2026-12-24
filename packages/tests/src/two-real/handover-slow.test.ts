import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Shop, alive } from './handover-shop'
import { BEFORE } from './supervised'

/**
 * B52 (FR-20.127): a handover between two real APIs whose database takes no write for a while. The API before cannot give
 * back what it holds and is ended hard; the new one's word that it serves does not come in its 30 s. One that comes late: `handover-late.test.ts`.
 */
const enabled = process.env.LGR_TWO_REAL === '1'

describe.skipIf(!enabled)('B52: a handover whose new API is slow to serve (FR-20.127)', () => {
  const shop = new Shop()
  const { server } = shop
  let first = 0

  beforeAll(async () => { await shop.open(); first = await shop.servesAndPrints(BEFORE) }, 300_000)
  afterAll(() => shop.close(), 120_000)

  test('no word in 30 s: it is ended, and the version before serves again', async () => {
    const { standby, asked, goesOn } = await shop.handsOverOnAHeldDatabase(first)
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
    const { standby, asked, goesOn } = await shop.handsOverOnAHeldDatabase(first)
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
})
