import { createHash } from 'node:crypto'
import type { Model } from 'mongoose'
import { logger } from '../logger/logger.js'

/**
 * Idempotency for the hot path (FR-20.37, #155).
 *
 * A client sends one `Idempotency-Key` per attempt and reuses it on a retry: a timeout at the
 * till, a proxy's 504, a double click. The key lives ON THE DOCUMENT the request creates
 * (`clientKey`, unique per org), never in a side table, so "was this done?" and "what was done"
 * are one read and cannot disagree.
 *
 * - **Same key, same body** → the first outcome, finishing any step a crash interrupted.
 * - **Same key, different body** → 422. A key names one request; reusing it for another is a
 *   client bug, and acting on it would hand back somebody else's receipt.
 * - **No key** → today's behaviour. That is the kill switch: a client stops sending it.
 */

/** Printable, bounded: a UUID fits, a request body pasted by mistake does not. */
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/

export class IdempotencyError extends Error {
  constructor(public statusCode: number, public code: string, message: string) {
    super(message)
    this.name = 'IdempotencyError'
  }
}

/**
 * The request's key, if it sent one. A malformed key is refused rather than ignored: a client
 * that believes it is protected must not silently run unprotected.
 */
export function readIdempotencyKey(headers: Record<string, string | undefined>): string | undefined {
  const raw = headers['idempotency-key']
  if (raw === undefined || raw === '') return undefined
  if (!KEY_PATTERN.test(raw)) {
    throw new IdempotencyError(400, 'idempotency_key_invalid', 'Idempotency-Key must be 8–128 characters of A–Z a–z 0–9 . _ : -')
  }
  read.add(headers)
  return raw
}

const read = new WeakSet<object>()

/**
 * Whether the route read this request's key, and so its answer is about it. Said to the client in a header: once a try had no
 * answer, a till ends the attempt only on such an answer (FR-20.134). ⚠ So a route looks for what the key made before it refuses.
 */
export const keyWasRead = (headers: object): boolean => read.has(headers)

/** JSON with object keys sorted at every depth, so two equal bodies always hash the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * What a retry must repeat exactly. `scope` folds in what the URL names (the session, the
 * operation), so one key reused on another route is a different request, not a replay.
 */
export function requestHash(scope: string, body: unknown): string {
  return createHash('sha256').update(scope).update('\0').update(stable(body)).digest('hex')
}

/** Throws 422 when a stored request does not match this one. */
export function assertSameRequest(stored: string | undefined, hash: string): void {
  if (stored !== hash) {
    throw new IdempotencyError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different request')
  }
}

/**
 * The filter on `clientKey` that finds a key through its index: `{ orgId, clientKey: clientKeyIs(key) }`.
 *
 * ⚠ #785: the `{orgId, clientKey}` indexes of `Invoice` and `POSSession` are partial
 * (`clientKey: { $type: 'string' }`), and on an equality alone the planner cannot prove that filter, so it
 * walked every document of the org by another `orgId` index. Every keyed till sale did, a new key read
 * every invoice the org ever had. With the `$type` beside the equality it reads the one index entry.
 * `clientKeyIs(keys[])` is the `$in` form.
 */
export function clientKeyIs(key: string): { $eq: string; $type: 'string' }
export function clientKeyIs(keys: string[]): { $in: string[]; $type: 'string' }
export function clientKeyIs(key: string | string[]): Record<string, unknown> {
  return Array.isArray(key) ? { $in: key, $type: 'string' } : { $eq: key, $type: 'string' }
}

/** MongoDB's duplicate-key error on the `{orgId, clientKey}` index. */
export function isDuplicateKey(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string }
  return e?.code === 11000 && (!e.keyPattern || 'clientKey' in e.keyPattern || /clientKey/.test(e.message ?? ''))
}

/**
 * How long one request may hold a keyed document. Generous: a fiscal device on a slow serial
 * line takes seconds per receipt, and a lease that lapsed mid-print would let a waiter resume
 * and print again. A crashed holder is resumed only after this has passed.
 */
export const LEASE_MS = 120_000

/**
 * Take the lease on a keyed document that is not finished. Returns the document when this
 * caller now holds it, null when someone else does.
 */
export async function takeLease(model: Model<any>, orgId: string, id: unknown): Promise<any | null> {
  const now = new Date()
  return model.findOneAndUpdate(
    {
      _id: id,
      orgId,
      completedAt: { $exists: false },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lt: now } }],
    },
    { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS) } },
    { new: true },
  ).lean().exec()
}

/**
 * #1617: past this what a run holds is too old to send a printer anything on, until the database says that it is still its own.
 * Short of the lease by what one command may take and by what two machines' clocks may differ; two renewals of `keepLease` may
 * fail before it.
 */
export const STOOD_STILL_MS = LEASE_MS - 20_000

/** What a run that prints held is not known to be its own any more: nothing more is sent. ⚠ It says nothing of what was sent before. */
export class RunStoodStillError extends Error {
  readonly code = 'run_stood_still'
  constructor() {
    super('LGR stood still while it was printing (the computer slept, the server was stopped, or its database did not answer), so it sent nothing more to the fiscal device')
    this.name = 'RunStoodStillError'
  }
}

/** What a printer asks before each command of the run that prints on it (`fiscal/device-turn.ts`). */
export interface Held {
  /** By the clocks alone: too old to go on without asking, or lost. It reads nothing. */
  late(): boolean
  /** Whether it is lost, for good. Only where it is `late` does it ask the database. */
  stoodStill(): Promise<boolean>
}

/** A moment by both clocks this process has. ⚠ Never one alone: `leaseClock` says what each of them hides. */
export interface Moment { wall: number; steady: number }
export const moment = (): Moment => ({ wall: Date.now(), steady: performance.now() })
/** How long ago it was, by the clock that says longer. */
export const since = (m: Moment): number => Math.max(Date.now() - m.wall, performance.now() - m.steady)

/** #1626: how long a command waits to hear whether its device is still this process's, and for how long after that, with no answer, the next ones go on. */
const ANSWER_WITHIN_MS = 3_000
const ASK_AGAIN_MS = 5_000

/** What says that a device is this process's (`fiscal-presence.service.ts#watchDevice`). */
export interface DeviceHeld {
  /** Whether that is so old, by what is kept in memory, that another process may have the device by now. */
  late(): boolean
  /** Whether this process knows by itself that it is not. Nothing is asked then. */
  lost(): boolean
  /** Asks the database, and throws where it cannot be read. A yes makes it fresh, there and in memory. */
  alone(): Promise<boolean>
}

/**
 * #1617: how old what a run holds is, read off the clock. While it is young nothing is asked, so an ordinary print reads no
 * database for it.
 *
 * ⚠ By both clocks, and the older one counts. A sleeping PC stops the steady clock on Linux and not on Windows, and the wall
 * clock shows the sleep on both. A wall clock set back would hide a stall, and the steady one still shows it. What neither
 * shows is a virtual machine that was paused, until its clock is set right.
 *
 * ⚠ The clock alone does not say that it is lost. A database that was away lets no renewal land, and a clock set forward looks
 * like a stall: nobody else had the device, and an ordinary receipt was cut. So where it is late, and only there, `stillOurs` is
 * asked, once however many commands wait for it. Yes: the clock starts again, from before it was asked, and is looked at again,
 * for its answer may have taken as long. No, or no answer: lost, and it stays lost whatever the database says later.
 *
 * #1626: and the `device`, whose row another process may take long before a lease lapses. It is the same look, asked earlier, and
 * a no is a no. ⚠ But no answer is none: a database that is away for a minute lets no heartbeat land, and nobody else can take
 * the device then either. So a command waits for it no longer than `ANSWER_WITHIN_MS`, and goes on while the lease is young. The
 * question stays asked, and its no still counts when it comes. ⚠ Both by the clocks and not by a timer: a process that stood still
 * in the wait or after it has a timer that ran out as it woke, and nobody was away.
 */
export function leaseClock(stillOurs: () => Promise<boolean> = async () => false, maxMs = STOOD_STILL_MS, device?: DeviceHeld) {
  let from = moment()
  let lost = false
  let asking: Promise<void> | undefined
  let askingDevice: Promise<boolean> | undefined
  /** When the last wait began that heard nothing of the device. */
  let unheard: Moment | undefined
  const goesOn = () => !!unheard && since(unheard) <= ANSWER_WITHIN_MS + ASK_AGAIN_MS
  const age = () => since(from)
  const late = () => lost || age() > maxMs || !!device && (device.lost() || (device.late() && !goesOn()))
  const askDevice = async () => {
    const began = moment()
    askingDevice ??= device!.alone().then(
      (ours) => { if (!ours) lost = true; unheard = undefined; return true },
      (e: any) => {
        logger.warn({ error: e?.message }, 'Whether the fiscal device is still held here could not be read: the print goes on, as its lease is young')
        return false
      },
    ).finally(() => { askingDevice = undefined })
    let timer: ReturnType<typeof setTimeout> | undefined
    const heard = await Promise.race([askingDevice, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ANSWER_WITHIN_MS) })])
    clearTimeout(timer)
    if (!heard) unheard = began
  }
  const ask = async () => {
    const sent = moment()
    const ours = await stillOurs().catch((e: any) => {
      logger.warn({ error: e?.message }, 'What a print holds could not be read: nothing more of it is sent')
      return false
    })
    if (ours) from = sent
    else lost = true
  }
  return {
    age,
    late,
    async stoodStill(): Promise<boolean> {
      while (!lost && late()) {
        if (device?.lost()) lost = true
        else await (age() > maxMs ? (asking ??= ask().finally(() => { asking = undefined })) : askDevice())
      }
      return lost
    },
    /** Before a renewal is sent; what it answers is called once that renewal landed, and only then does it count, from when it was sent. */
    renewing() {
      const sent = moment()
      return () => { if (!late()) from = sent }
    },
  }
}

/**
 * What a lease alone does not say, asked where its clock is late. `stands`: what its document has to say besides the lease.
 * `device`: whether nobody but this process has had it.
 */
export interface StillOurs { stands(): Record<string, unknown>; device: DeviceHeld }

/**
 * A lease renewed every `everyMs` for as long as the work under it runs. `mine`: every value this run may have left there, for a
 * renewal whose answer was lost may have landed all the same. `which`: what a renewal asks of the lease that stands.
 * One write at a time: a renewal beside the question would change the lease it asks about.
 */
function renewed(model: Model<any>, where: Record<string, unknown>, lease: Date | null, everyMs: number, which: (mine: Date[], age: number) => Record<string, unknown>, its?: StillOurs) {
  const mine: Date[] = lease ? [lease] : []
  let last: Promise<unknown> = Promise.resolve()
  const inLine = <T>(step: () => Promise<T>): Promise<T> => {
    const done = last.then(step)
    last = done.catch(() => { /* the next one, or the lease lapses, which is the safe way round */ })
    return done
  }
  const write = async (leaseUntil: Record<string, unknown>, also: Record<string, unknown> = {}): Promise<boolean> => {
    const next = new Date(Date.now() + LEASE_MS)
    mine.push(next)
    return !!(await model.updateOne({ ...where, ...also, leaseUntil }, { $set: { leaseUntil: next } }).exec())?.matchedCount
  }
  /**
   * ⚠ The document and the device, both. The document may still be this run's while another till has printed on the device, whose
   * receipt is what is open there now. And the device may have been this process's all along while another run printed the document,
   * or a person gave it up. A document that never had a lease is asked about and gets none.
   */
  const clock = leaseClock(its && (async () => await inLine(async () => {
    if (await write({ $in: [...mine] }, its.stands())) return true
    return !lease && !!await model.exists({ ...where, ...its.stands(), leaseUntil: null }).exec()
  }) && await its.device.alone()), undefined, its?.device)
  const renew = () => {
    void inLine(async () => {
      const landed = clock.renewing()
      if (await write(which([...mine], clock.age()))) landed()
    }).catch(() => { /* `inLine` goes on after it */ })
  }
  return { mine, clock, renew, timer: setInterval(renew, everyMs), last: () => last }
}

/**
 * Keep a lease for as long as the work under it runs, renewed at once and then every `everyMs`.
 * Returns what stops it. A print queued behind a Z takes minutes, and a lease set once at the insert
 * lapses under it: a lapsed lease reads as a dead request, and what finishes a dead request would
 * then finish a live one. A process that dies stops renewing, which is what a lease is for.
 * What stops it answers once the last renewal has landed: whoever gives the lease back after it is not overwritten (#1553).
 * Its `held` is what a printer asks (`leaseClock`, #1617), and `its` what is asked for it then. ⚠ Woken after its lease lapsed,
 * it renews it only while it stands lapsed: another run's is not this one's to renew.
 */
export function keepLease(model: Model<any>, id: unknown, everyMs = LEASE_MS / 3, its?: StillOurs & { lease?: Date | null }): (() => Promise<unknown>) & { held: Held } {
  const kept = renewed(model, { _id: id, completedAt: { $exists: false } }, its?.lease ?? null, everyMs, (_, age) => (age < LEASE_MS ? { $exists: true } : { $lt: new Date() }), its)
  kept.renew()
  kept.timer.unref?.()
  return Object.assign(() => {
    clearInterval(kept.timer)
    return kept.last()
  }, { held: kept.clock })
}

/**
 * The same of a lease the caller wrote itself, just now, which is its name: it renews no other's. What stops it answers every
 * value it may stand at, for a filter that gives back this run's and no other's.
 */
export function holdLease(model: Model<any>, where: Record<string, unknown>, lease: Date, everyMs = LEASE_MS / 3, its?: StillOurs): (() => Promise<Date[]>) & { held: Held } {
  const kept = renewed(model, where, lease, everyMs, mine => ({ $in: mine }), its)
  kept.timer.unref?.()
  return Object.assign(async () => {
    clearInterval(kept.timer)
    await kept.last()
    return kept.mine
  }, { held: kept.clock })
}

/** How long a duplicate waits for the request doing the work before answering 409. */
export const WAIT_MS = 30_000

/**
 * Wait for another request to finish a keyed document. Returns it once `completedAt` is set,
 * or null if the holder is still busy after `WAIT_MS` (the client retries later with the same
 * key) or its lease lapsed (the caller may take over).
 */
export async function waitForCompletion(
  model: Model<any>,
  orgId: string,
  id: unknown,
  { waitMs = WAIT_MS, pollMs = 150 }: { waitMs?: number; pollMs?: number } = {},
): Promise<{ doc: any | null; leaseLapsed: boolean }> {
  const deadline = Date.now() + waitMs
  for (;;) {
    const doc = await model.findOne({ _id: id, orgId }).lean().exec() as any
    if (!doc) return { doc: null, leaseLapsed: false }
    if (doc.completedAt) return { doc, leaseLapsed: false }
    if (!doc.leaseUntil || new Date(doc.leaseUntil).getTime() < Date.now()) return { doc, leaseLapsed: true }
    if (Date.now() >= deadline) return { doc: null, leaseLapsed: false }
    await new Promise(r => setTimeout(r, pollMs))
  }
}
