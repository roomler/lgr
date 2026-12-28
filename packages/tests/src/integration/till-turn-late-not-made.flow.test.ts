import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { config } from 'config'
import { forgetAllHomes } from 'db/home/home'
import { Desktop } from 'db/models'
import { deviceRefusedBy } from 'services/biz/desktop/till-turn.service'
import { deviceTurn } from 'fiscal/device-turn'
import { createApiApp } from '../../../api/src/api.js'
import { X, backShop } from '../helpers/till-back-shop.js'
import { V, check } from '../helpers/till-check-shop.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup.js'

/**
 * FR-20.139 (#1724): a till's own turn keeps one name through several ways back, so `back_not_made` says by its report's
 * number and time which yes it answers. A late copy ends no later yes; a word that answers the one that stands always does.
 */

const SEC = 1000
const DAY = 24 * 60 * 60 * SEC
let app: any
const saved = config.desktop.releaseVersion
beforeAll(async () => { await setupTestDB(); app = createApiApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { config.desktop.releaseVersion = saved; forgetAllHomes(); await clearCollections() }, 30_000)

type Shop = Awaited<ReturnType<typeof backShop>>
/** The till's clock, `ago` before now. */
const clock = (ago = 0) => new Date(Date.now() - ago).toISOString()
const prints = (w: Shop) => deviceTurn(w.a.deviceId, async () => 'prints').catch((e: any) => e.reason ?? e.message)
const notMade = (turn: string, seq?: number, clientTime?: string, reason = 'called_off') =>
  ({ appVersion: V, wayBackTo: X, seq, clientTime, turn: { step: 'back_not_made', turn, version: V, reason } })
/** The hub's answer to a report's word. */
const says = async (w: Shop, body: unknown) => (await w.report(w.a, body)).body.turn
/** The till is refused by `turn`, at the sealed yes to its way back. */
const stands = async (w: Shop, turn: string) => {
  expect(await prints(w)).toBe('till_updating')
  expect(await deviceRefusedBy(w.a.deviceId)).toBe(turn)
  expect((await w.record()).turn).toMatchObject({ name: turn, step: 'going_back', sealed: true })
}
/** Its yes is over, and the till prints. */
const ended = async (w: Shop) => {
  expect(await prints(w)).toBe('prints')
  expect(await w.record()).toMatchObject({ turn: null, backNotMade: [{ turn: expect.any(String) }] })
}

/** The way back of the till's own turn, its second question numbered `seq`, and its yes sealed. */
async function going(seq?: number) {
  const w = await backShop(app)
  const turn = await w.installed(w.a)
  expect((await w.back(w.a)).turn).toBe(turn)
  expect((await w.confirm(w.a, turn, {}, seq)).answer).toBe('yes')
  await stands(w, turn)
  return { w, turn }
}

describe('a late copy of `back_not_made` ends no later yes', () => {
  for (const next of ['a second press', 'a failed check'] as const) {
    it(`after a press called off, then ${next}`, async () => {
      const w = await backShop(app)
      const turn = await w.installed(w.a)
      // A press, called off; the first answer to `give_back` lost, so the shell says `back_not_made` too.
      expect((await w.back(w.a, 'person', 'p1')).turn).toBe(turn)
      expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: true })
      expect(await w.word(w.a, { step: 'give_back', turn })).toMatchObject({ ack: true, acted: false })
      const [late, other] = [notMade(turn, 50, clock()), notMade(turn, 51, clock())]
      expect(await says(w, late)).toMatchObject({ ack: true, acted: false })
      if (next === 'a second press') expect((await w.back(w.a, 'person', 'p2')).turn).toBe(turn)
      else {
        await w.said(w.a, check('back', { turn }))
        await w.word(w.a, { step: 'verdict', turn, verdict: 'failed', backTo: X })
      }
      expect((await w.confirm(w.a, turn, {}, 55)).answer).toBe('yes')
      await stands(w, turn)
      expect(await says(w, late)).toEqual({ step: 'back_not_made', turn, ack: true, acted: false })
      await stands(w, turn)
      // Another copy, of a report the hub has not had: the kept report's number does not say it is late.
      expect(await says(w, other)).toMatchObject({ ack: true, acted: false })
      await stands(w, turn)
      expect((await w.record()).backNotMade ?? []).toEqual([])
      expect(await w.install(w.b)).toBe('stopped')
      // And the word that answers this yes ends it.
      expect(await says(w, notMade(turn, 61, clock(), 'installer_ended'))).toMatchObject({ ack: true, acted: true })
      await ended(w)
    })
  }

  it('the other five words, as late, change nothing either', async () => {
    const words: any[] = [
      { step: 'back_not_made', reason: 'called_off' }, { step: 'give_back' }, { step: 'installing' }, { step: 'started' },
      { step: 'verdict', verdict: 'passed', printerAnswered: true }, { step: 'verdict', verdict: 'failed', backTo: X },
    ]
    for (const before of ['called off', 'not made'] as const) {
      for (const word of words) {
        const w = await backShop(app)
        const first = await w.installed(w.a)
        await w.back(w.a, 'person', 'p1')
        if (before === 'called off') await w.word(w.a, { step: 'give_back', turn: first })
        else {
          await w.confirm(w.a, first, {}, 45)
          expect(await says(w, notMade(first, 47, clock(), 'installer_did_not_start'))).toMatchObject({ acted: true })
        }
        const { turn } = await w.back(w.a, 'person', 'p2')
        // Not made, its turn ended: the next way back has another name, which is row 90's guard.
        expect({ before, same: turn === first }).toEqual({ before, same: before === 'called off' })
        expect((await w.confirm(w.a, turn, {}, 55)).answer).toBe('yes')
        const taken = await says(w, { appVersion: V, wayBackTo: X, seq: 50, clientTime: clock(20 * SEC), turn: { ...word, turn: first, version: V } })
        expect({ before, word, acted: taken.acted }).toEqual({ before, word, acted: false })
        await stands(w, turn)
        await clearCollections()
      }
    }
  }, 60_000)

  it('by the till\'s own clock, hours off as it may be', async () => {
    for (const off of [-3 * 60 * 60 * SEC, 3 * 60 * 60 * SEC]) {
      const { w, turn } = await going(55)
      await Desktop.updateOne({ _id: w.a.id }, { $set: { 'lastPresence.clockSkewMs': off } })
      expect(await says(w, notMade(turn, 50, clock(20 * SEC - off)))).toMatchObject({ ack: true, acted: false })
      await stands(w, turn)
      // The counter began again, and the same clock says that the word came after the yes.
      await Desktop.updateOne({ _id: w.a.id }, { $set: { 'lastPresence.clockSkewMs': off } })
      expect(await says(w, notMade(turn, 4, clock(-off)))).toMatchObject({ ack: true, acted: true })
      await ended(w)
      await clearCollections()
    }
  })
})

describe('a `back_not_made` that answers the yes that stands always ends it', () => {
  it('its number equal: a disk that takes nothing gives the question and the word the same one', async () => {
    const { w, turn } = await going(55)
    expect(await says(w, notMade(turn, 55, clock(20 * SEC)))).toMatchObject({ ack: true, acted: true })
    await ended(w)
  })

  it('no number on the word, or none on the question', async () => {
    const said = await going(55)
    expect(await says(said.w, notMade(said.turn, undefined, clock(20 * SEC)))).toMatchObject({ acted: true })
    await ended(said.w)
    await clearCollections()
    const asked = await going()
    await asked.w.confirm(asked.w.a, asked.turn)
    expect((await asked.w.record()).turn.seq).toBeUndefined()
    expect(await says(asked.w, notMade(asked.turn, 3, clock(20 * SEC)))).toMatchObject({ acted: true })
    await ended(asked.w)
  })

  it('the counter began again (its file lost, or an earlier one back): made after the yes by the till\'s clock', async () => {
    const { w, turn } = await going(55)
    expect(await says(w, notMade(turn, 2, clock()))).toMatchObject({ ack: true, acted: true })
    await ended(w)
  })

  it('the counter and the clock both began again: a day old is no copy on its way', async () => {
    const { w, turn } = await going(55)
    expect(await says(w, notMade(turn, 2, clock(DAY + 60 * SEC)))).toMatchObject({ ack: true, acted: true })
    await ended(w)
  })

  it('the second question said again after its counter began again: the yes is of that number', async () => {
    const { w, turn } = await going(55)
    expect((await w.confirm(w.a, turn, {}, 2)).answer).toBe('yes')
    expect((await w.record()).turn.seq).toBe(2)
    // (its clock was set back with it)
    expect(await says(w, notMade(turn, 4, clock(20 * SEC)))).toMatchObject({ ack: true, acted: true })
    await ended(w)
  })
})
