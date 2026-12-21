/**
 * A preload that moves the test process's clock to another moment and lets it run on from there (#1442):
 *
 *   TZ=UTC LGR_TEST_CLOCK_AT=23:30 bun run test --preload ./packages/tests/src/clock-at.ts [files...]
 *
 * `LGR_TEST_CLOCK_AT` is a time of day in UTC (`23:30`, today's date) or a whole moment (`2026-12-31T23:30:00Z`).
 * What it finds: a test that takes "today" as the UTC date (`new Date().toISOString().slice(0, 10)`) where the server
 * dates a document in the org's zone (`orgToday`, Sofia by default), which differ from 22:00 to 24:00 UTC.
 *
 * ⚠ Why not `setSystemTime` (bun:test): it stops the clock, and a test that polls until a deadline or waits for a
 * moment to pass then never ends. Here `Date.now()` and `new Date()` are the real clock plus a fixed offset.
 * ⚠ What it does not move: the clock of the mongod (`$$NOW`, a TTL index), a child process's, and
 * `Intl.DateTimeFormat#format()` called with no date; a test that calls `setSystemTime` keeps the time it set. Compare a run at 23:30 with one at 12:00 (`LGR_TEST_CLOCK_AT=12:00`): what fails in both is the
 * preload's, what fails only at 23:30 is a test's date.
 */
const at = process.env.LGR_TEST_CLOCK_AT
if (at) {
  const RealDate = Date
  const realNow = RealDate.now()
  const target = /^\d{1,2}:\d{2}$/.test(at)
    ? RealDate.parse(`${new RealDate(realNow).toISOString().slice(0, 10)}T${at.padStart(5, '0')}:00.000Z`)
    : RealDate.parse(at)
  if (Number.isNaN(target)) throw new Error(`LGR_TEST_CLOCK_AT is no time: ${at}`)
  const offset = target - realNow
  // A test that sets the clock itself (`setSystemTime`) reads its own time: the real clock then stands away from the
  // monotonic one by more than a drift, and no offset is added.
  const perfAtStart = performance.now()
  const now = () => {
    const real = RealDate.now()
    return Math.abs(real - realNow - (performance.now() - perfAtStart)) > 5_000 ? real : real + offset
  }
  // A function, not a subclass: what it makes is a plain Date (its prototype, `instanceof`, a structured clone).
  function ShiftedDate(this: unknown, ...args: unknown[]): unknown {
    if (!new.target) return new RealDate(now()).toString()
    return args.length === 0 ? new RealDate(now()) : new (RealDate as any)(...args)
  }
  ShiftedDate.prototype = RealDate.prototype
  Object.defineProperties(ShiftedDate, {
    now: { value: now, writable: true, configurable: true },
    parse: { value: RealDate.parse, writable: true, configurable: true },
    UTC: { value: RealDate.UTC, writable: true, configurable: true },
    length: { value: 7 },
    // Mongoose reads a schema's `type: Date` by its name.
    name: { value: 'Date' },
  })
  globalThis.Date = ShiftedDate as unknown as DateConstructor
  console.warn(`[clock-at] the clock reads ${new Date().toISOString()} (TZ=${process.env.TZ ?? 'unset'})`)
}
