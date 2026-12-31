import { describe, it, expect } from 'bun:test'
import { calendarDate, documentDay, documentDayWindow, endOfDate, isDateOnly, localDayEnd, localDayOf, localDayStart, shopClock } from 'services/biz/local-day'
import { suptoPeriod } from 'services/biz/supto-export.service'

/**
 * FR-21 B-7 — a Bulgarian calendar day as UTC instants. `new Date('2026-10-21')` is 00:00 UTC,
 * which as the end of a period dropped the whole last day from the SUPTO POS tables.
 */

it('#1602: a moment on the shop’s clock, with its day where that is another than now’s there', () => {
  const at = new Date('2026-12-24T22:03:00Z'), now = new Date('2026-12-24T21:55:00Z')
  expect([shopClock(at, 'Europe/Sofia', now), shopClock(at, 'America/New_York', now), shopClock(at, 'Europe/Sofia', at)]).toEqual(['25.12. 00:03', '17:03', '00:03'])
})

it('#1910: the day a stored date names: a calendar date its own in every zone, a moment the day of the zone\'s clock', () => {
  const days = (value: unknown) => ['Europe/Sofia', 'America/New_York', 'UTC'].map(zone => documentDay(value as any, zone))
  for (const calendar of ['2026-12-31', '2026-12-31T00:00:00.000Z', new Date('2026-12-31')]) expect(days(calendar)).toEqual(['2026-12-31', '2026-12-31', '2026-12-31'])
  expect(days('2026-12-30T22:30:00.000Z')).toEqual(['2026-12-31', '2026-12-30', '2026-12-30'])
  expect(days(new Date('2026-07-14T21:30:00Z'))).toEqual(['2026-07-15', '2026-07-14', '2026-07-14'])
  for (const none of [null, undefined, '', 'no date']) expect(days(none)).toEqual(['', '', ''])
})

describe('localDayStart / localDayEnd (Europe/Sofia)', () => {
  it('summer time is UTC+3', () => {
    expect(localDayStart('2026-07-15').toISOString()).toBe('2026-07-14T21:00:00.000Z')
    expect(localDayEnd('2026-07-15').toISOString()).toBe('2026-07-15T20:59:59.999Z')
  })

  it('winter time is UTC+2', () => {
    expect(localDayStart('2026-01-15').toISOString()).toBe('2026-01-14T22:00:00.000Z')
    expect(localDayEnd('2026-01-15').toISOString()).toBe('2026-01-15T21:59:59.999Z')
  })

  it('the day the clocks go back is 25 hours long', () => {
    // 2026-10-25: 04:00 EEST → 03:00 EET.
    const start = localDayStart('2026-10-25')
    const end = localDayEnd('2026-10-25')
    expect(start.toISOString()).toBe('2026-10-24T21:00:00.000Z')
    expect(end.toISOString()).toBe('2026-10-25T21:59:59.999Z')
    expect((end.getTime() + 1 - start.getTime()) / 3600_000).toBe(25)
  })

  it('the day the clocks go forward is 23 hours long', () => {
    // 2026-03-29: 03:00 EET → 04:00 EEST.
    const start = localDayStart('2026-03-29')
    const end = localDayEnd('2026-03-29')
    expect(start.toISOString()).toBe('2026-03-28T22:00:00.000Z')
    expect((end.getTime() + 1 - start.getTime()) / 3600_000).toBe(23)
  })

  it('crosses month and year ends', () => {
    expect(localDayEnd('2026-12-31').toISOString()).toBe('2026-12-31T21:59:59.999Z')
    expect(localDayStart('2027-01-01').toISOString()).toBe('2026-12-31T22:00:00.000Z')
  })

  it('takes another zone when asked', () => {
    expect(localDayStart('2026-07-15', 'UTC').toISOString()).toBe('2026-07-15T00:00:00.000Z')
  })

  it('refuses what is not a calendar date', () => {
    expect(isDateOnly('2026-07-15')).toBe(true)
    expect(isDateOnly('2026-07-15T10:00:00Z')).toBe(false)
    expect(() => localDayStart('15.07.2026')).toThrow()
  })
})

describe('localDayOf (Europe/Sofia)', () => {
  it('a date-only value (00:00 UTC) is the same day', () => {
    expect(localDayOf(new Date('2026-10-21'))).toBe('2026-10-21')
    expect(localDayOf('2026-01-01T00:00:00.000Z')).toBe('2026-01-01')
  })
  it('a moment after midnight in Sofia is the next day, whatever the UTC date', () => {
    expect(localDayOf('2026-10-20T22:30:00.000Z')).toBe('2026-10-21') // summer time, UTC+3
    expect(localDayOf('2026-12-31T22:30:00.000Z')).toBe('2027-01-01') // winter time, UTC+2
    expect(localDayOf('2026-12-31T21:59:59.999Z')).toBe('2026-12-31')
  })
  it('across the change to winter time (25 October 2026)', () => {
    expect(localDayOf('2026-10-24T21:00:00.000Z')).toBe('2026-10-25') // 00:00 EEST
    expect(localDayOf('2026-10-25T21:59:00.000Z')).toBe('2026-10-25') // 23:59 EET
    expect(localDayOf('2026-10-25T22:00:00.000Z')).toBe('2026-10-26')
  })
  it('an invalid date is no day', () => {
    expect(localDayOf('not a date')).toBe('')
  })
})

describe('suptoPeriod', () => {
  it('a one-day export covers the whole Bulgarian day', () => {
    const p = suptoPeriod('2026-10-21', '2026-10-21')
    expect(p.dateFrom.toISOString()).toBe('2026-10-20T21:00:00.000Z')
    expect(p.dateTo.toISOString()).toBe('2026-10-21T20:59:59.999Z')
  })

  it('a date-only cash sale (00:00 UTC) still falls inside its Bulgarian day', () => {
    const p = suptoPeriod('2026-10-21', '2026-10-21')
    const issueDate = new Date('2026-10-21')
    expect(issueDate >= p.dateFrom && issueDate <= p.dateTo).toBe(true)
    const nextDay = new Date('2026-10-22')
    expect(nextDay <= p.dateTo).toBe(false)
  })

  it('a full timestamp is taken as it is', () => {
    const p = suptoPeriod('2026-10-21T08:00:00.000Z', '2026-10-21T09:00:00.000Z')
    expect(p.dateFrom.toISOString()).toBe('2026-10-21T08:00:00.000Z')
    expect(p.dateTo.toISOString()).toBe('2026-10-21T09:00:00.000Z')
  })
})

describe('a list\'s to bound and a document\'s day (#1355)', () => {
  it('a calendar date as `to` runs to 23:59:59.999 of that day; a timestamp bounds where it says', () => {
    expect(endOfDate('2026-12-15').toISOString()).toBe('2026-12-15T23:59:59.999Z')
    // INV-2000130766's issueDate, which `new Date('2026-12-15')` as the bound left out.
    expect(new Date('2026-12-15T13:47:03.945Z') <= endOfDate('2026-12-15')).toBe(true)
    expect(endOfDate('2026-12-15T10:00:00.000Z').toISOString()).toBe('2026-12-15T10:00:00.000Z')
  })

  it("calendarDate is the day an instant falls on in the zone, kept as 00:00 UTC", () => {
    expect(calendarDate('2026-12-15T13:47:03.945Z').toISOString()).toBe('2026-12-15T00:00:00.000Z')
    // 00:30 in Sofia on the 16th.
    expect(calendarDate('2026-12-15T22:30:00.000Z').toISOString()).toBe('2026-12-16T00:00:00.000Z')
    expect(calendarDate('2026-12-15T22:30:00.000Z', 'UTC').toISOString()).toBe('2026-12-15T00:00:00.000Z')
  })
})

describe('documentDayWindow holds exactly the documents whose day lies within it, whichever way they keep it (#1919, #1457)', () => {
  const DAY = 86_400_000
  const holds = (w: ReturnType<typeof documentDayWindow>, at: number) => !w || (
    (!w.$gte || at >= +w.$gte) && (!w.$lte || at <= +w.$lte) && (!w.$ne || at !== +w.$ne) && (!w.$not || !(at > +w.$not.$gt && at < +w.$not.$lt)))
  // One day, a month, a year, and periods that begin or end on the days the clocks of Sofia and New York change.
  const PERIODS = [['2026-12-31', '2026-12-31'], ['2026-07-01', '2026-07-31'], ['2026-01-01', '2026-12-31'], ['2026-03-08', '2026-03-29'], ['2026-10-25', '2026-11-01']]
  for (const zone of ['Europe/Sofia', 'Europe/Berlin', 'UTC', 'America/New_York', 'Pacific/Kiritimati', 'Etc/GMT+12']) {
    it(zone, () => {
      const wrong: unknown[] = []
      for (const [from, to] of PERIODS) {
        for (const end of [from, to]) {
          const midnight = Date.parse(`${end}T00:00:00.000Z`)
          // Stored days, and a moment on, just before and just after every quarter of an hour of the four days around the end.
          const quarters = Array.from({ length: 4 * 24 * 4 }, (_, i) => midnight - 2 * DAY + i * 900_000)
          for (const at of quarters.flatMap(q => [q, q - 1, q + 1])) {
            const day = documentDay(at, zone)
            for (const [f, t] of [[from, to], [from, undefined], [undefined, to]]) {
              const wanted = (!f || day >= f) && (!t || day <= t)
              if (holds(documentDayWindow(f, t, zone), at) !== wanted) wrong.push([f, t, new Date(at).toISOString(), wanted])
            }
          }
        }
      }
      expect(wrong).toEqual([])
    })
  }

  it('is a plain range at and east of UTC; no end is no window; a full timestamp bounds where it says', () => {
    expect(documentDayWindow('2026-07-01', '2026-07-31', 'Europe/Sofia'))
      .toEqual({ $gte: new Date('2026-06-30T21:00:00.000Z'), $lte: new Date('2026-07-31T20:59:59.999Z') })
    expect([documentDayWindow(undefined, '', 'Europe/Sofia'), documentDayWindow(null, undefined, 'America/New_York')]).toEqual([null, null])
    expect(documentDayWindow('2026-07-01T10:00:00.000Z', '2026-07-31T11:00:00.000Z', 'America/New_York'))
      .toEqual({ $gte: new Date('2026-07-01T10:00:00.000Z'), $lte: new Date('2026-07-31T11:00:00.000Z') })
  })
})
