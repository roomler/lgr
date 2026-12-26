/**
 * FR-20.129 (#1293): the yes to a sale page's reload, in the process that holds the device (`fiscal/device-turn.ts`), on a
 * clock handed in. `two-node/page-reload.test.ts` holds the whole of it on two real processes.
 */
import { describe, expect, it } from 'bun:test'
import {
  DeviceUpdatingError, PAGE_YES_MS, deviceTurn, documentOnItsWay, endPageYes, givePageYes, giveYesPart, pageYesHolds, takePageYesBack, takeYesPartBack, yesPartHolds, PAGE_SHUT_WORDS,
} from 'fiscal/device-turn'
import { unanswered } from 'fiscal/eltrade-transport'
import { refusedInWords } from '../../../api/src/websocket/till-give-back'
import { captureRejection } from '../helpers/capture-rejection'

let n = 0
const device = () => `page-yes-${++n}`

describe('the yes to a page that reloads (FR-20.129)', () => {
  it('refuses what prints from the yes, and not what only opens or closes the connection', async () => {
    const d = device()
    expect(givePageYes(d, 'q1', false)).toBe(true)
    let ran = 0
    expect(await captureRejection(deviceTurn(d, async () => { ran++ }))).toBeInstanceOf(DeviceUpdatingError)
    expect(ran).toBe(0)
    await deviceTurn(d, async () => { ran++ }, { printsNothing: true })
    takePageYesBack(d, 'q1')
    await deviceTurn(d, async () => { ran++ })
    expect(ran).toBe(2)
  })

  it('is not given over an open receipt, a turn taken, or a document on its way', async () => {
    const d = device()
    expect(givePageYes(d, 'q1', true)).toBe(false)
    let end = () => {}
    const turn = deviceTurn(d, () => new Promise<void>(resolve => { end = resolve }))
    await Bun.sleep(1)
    expect(givePageYes(d, 'q2', false)).toBe(false)
    end()
    await turn
    await Bun.sleep(1)
    const over = documentOnItsWay(d)
    expect(givePageYes(d, 'q3', false)).toBe(false)
    over()
    expect(givePageYes(d, 'q4', false)).toBe(true)
  })

  it('lasts 2 minutes, and a copy of its question neither lengthens it nor brings it back', () => {
    const d = device()
    expect(givePageYes(d, 'q1', false, 0)).toBe(true)
    expect(givePageYes(d, 'q1', false, PAGE_YES_MS - 1)).toBe(true)
    expect(pageYesHolds(d, PAGE_YES_MS - 1)).toBe('q1')
    expect(pageYesHolds(d, PAGE_YES_MS)).toBeNull()
    expect(givePageYes(d, 'q1', false, PAGE_YES_MS + 1)).toBe(false)
    expect(givePageYes(d, 'q2', false, PAGE_YES_MS + 1)).toBe(true)
  })

  it('ends at a registration, and only by its own name at the page\'s word', () => {
    const d = device()
    givePageYes(d, 'q1', false)
    expect(takePageYesBack(d, 'q0')).toBe(false)
    expect(pageYesHolds(d)).toBe('q1')
    endPageYes(d)
    expect(pageYesHolds(d)).toBeNull()
    expect(givePageYes(d, 'q1', false)).toBe(false)
  })

  it('and an update\'s part of a yes on the same device are two: neither ends the other', () => {
    const d = device()
    expect(giveYesPart(d, 'confirm', false)).toBe(true)
    expect(givePageYes(d, 'q1', false)).toBe(true)
    endPageYes(d)
    expect(yesPartHolds(d)).toBe(true)
    givePageYes(d, 'q2', false)
    takeYesPartBack(d, 'confirm')
    expect(pageYesHolds(d)).toBe('q2')
  })

  it('a command the page did not pass on names that cause, and gives no advice about the line', () => {
    expect(refusedInWords('page_reloading')).toBe(PAGE_SHUT_WORDS)
    expect(unanswered(refusedInWords('page_reloading')!)).toEqual({ kind: 'protocol', message: PAGE_SHUT_WORDS })
  })
})
