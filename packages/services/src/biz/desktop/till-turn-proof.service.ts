import { Desktop, DesktopRollout, type IDesktopRollout } from 'db/models'
import { mongoose } from 'db/connection'
import { QUERY_TIME_LIMIT_MS } from 'db/plugins/query-time-limit'
import { logger } from '../../logger/logger.js'
import { TRIES, freedPass, listed, passOfFreed, printerProven, same, writeIf } from './till-turn.service.js'

/**
 * #1476, "The turn": the printer proven by what the hub reads of the till's own device. The turn's own rules, and the
 * one rule a proof is read by (`printerProven`), are in `till-turn.service.ts`; this part left it when it passed
 * 1 000 lines (FR-32.26, #1476 mend 3).
 */

/** #1476: a till's device answers often (a receipt is a dozen commands): its proof is looked for this often at most. */
export const PROOF_EVERY_MS = 30_000
const proofTried = new Map<string, number>()

/**
 * #1476: whether a command's answer says the device works. It answered: the command fulfilled (a rejection, a timeout
 * or a refusal is no answer, `tracked` tells none of them). A status read says more: connected, with no condition that
 * stops the device (`errors`: out of paper, a fiscal memory error, …; a `warning` does not stop it), since a driver
 * answers a read that failed as `connected: false`. Opening or closing the transport reaches no device.
 */
export function healthyAnswer(method: string, result: unknown): boolean {
  if (method === 'connect' || method === 'disconnect') return false
  if (method !== 'getStatus') return true
  const s = result as { connected?: boolean; errors?: unknown[] } | null | undefined
  return s?.connected === true && !s.errors?.length
}

/** #1526: a till that waits asks again within its `retryAfterSec`; one not heard for this long waits no more. */
const WAITS_MS = 5 * 60_000

/**
 * #1526: whether the hub should ask this till's device for its status, by the rule its proof is taken by
 * (`provePrinterByDevice`): `not_updated` (no record says the till runs the version it took), `proven`, `wanted`, or
 * `waited` (wanted, and a till waits for it now). A read; where it is wanted, the next answer is not held back by
 * `PROOF_EVERY_MS` (an answer from before the till's `started` would otherwise cost it 30 s).
 */
export async function printerAsk(orgId: string, desktopId: string, deviceId: string, now = Date.now()): Promise<'not_updated' | 'proven' | 'wanted' | 'waited'> {
  const till = await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }, { appVersion: 1, fiscalDeviceIds: 1 }).maxTimeMS(QUERY_TIME_LIMIT_MS).lean()
  if (!till?.appVersion || !(till.fiscalDeviceIds ?? []).some(id => String(id) === deviceId)) return 'not_updated'
  const r = await DesktopRollout.findOne({
    orgId, version: till.appVersion,
    // FR-20.128: one proven but for its printer is asked too: its first answer is what its shell waits for.
    $or: [{ 'passed.desktopId': till._id }, { 'turn.desktopId': till._id, 'turn.step': 'started' }, { checks: { $elemMatch: { desktopId: till._id, outcome: 'printer_owed' } } }],
  }).maxTimeMS(QUERY_TIME_LIMIT_MS).lean<IDesktopRollout>()
  if (!r) return 'not_updated'
  // Its own answer at `started` is kept already, and counts once it passes.
  if (printerProven(r, now) || same(r.printerProof?.desktopId, till._id)) return 'proven'
  proofTried.delete(`${orgId}:${desktopId}:${deviceId}`)
  return r.waiting.some(w => w.reason === 'printer_unproven' && now - new Date(w.since).getTime() < WAITS_MS) ? 'waited' : 'wanted'
}

/**
 * #1476: the printer proven by the device the hub reads, for a shell that says no `printerAnswered` (B56's, 0.1.18
 * among them). Before, only a verdict `passed` with `printerAnswered: true` (B57's) set `printerAnswered`, so in a shop
 * with two device tills or more every rollout held every device till after the first at `printer_unproven`.
 *
 * A command `deviceId` ANSWERED, healthy (`healthyAnswer`), through the bridge of `desktopId` registered in this process
 * (the bridge's own desktop token names its till: `fiscal-device.service.ts#registerPrinter`'s holder) proves the
 * printer under the version that till runs, on that version's record, when all of this holds:
 * - the device is that till's own (its row's `fiscalDeviceIds`), and the till is active;
 * - the till's row runs the version (`appVersion`, which its own report sets, the report that carries its `started`);
 * - and on that record the till PASSED (in `passed`: its verdict `passed`, or a report of the version that ended a
 *   legacy hold), or holds the turn at `started`: its own word that it runs the version. So an answer from before the
 *   version, while it installs (the hub refuses its printing then, the shell every command), or from another till,
 *   proves nothing; and none is kept to be read later: only an answer that comes after that word counts.
 * - no printer proven under it yet (`printerProven`, mend 2): the shell's `printerAnswered`, the stronger proof, is never
 *   written over, nor a device's proof that counts; one of a till not in `passed` counts for nobody and gives way.
 *
 * Mend 3 (ruling 2): the stored record never says more than counts. The proof sets `printerAnswered: true` only when it
 * counts at its write: its till in `passed`, or holding a legacy turn run out, whose pass this same write keeps
 * (`passOfFreed`). At `started` it is stored with `printerAnswered` false, and that till's pass sets it (`passProof`);
 * a till skipped, ended, failed or gone back never does. A pre-#1476 API reads `printerAnswered` raw: a pod of a rolling
 * deploy, or an image rolled back, must never give the next device till its turn on a proof that counts for nobody.
 *
 * Only the org's home writes the record (`tenantPlugin`'s guard: `HomeElsewhereError`), and a bridge registers only
 * there (`fiscal-bridge-device.ts#offHome`). Mend 3: the write is a compare-and-set on `rev`, and moves it, so a pass
 * written on the record as read before it loses and reads again (and sees the proof), and this write, losing to a pass,
 * reads again (and counts). A till that asks between this write and its own `keepWaiting` is not told, and asks again
 * after its `retryAfterSec`. Returns the tills told to wait `printer_unproven` on that record when the proof counts at
 * its write: they may ask again; otherwise none (the till's pass tells every waiter).
 */
export async function provePrinterByDevice(orgId: string, desktopId: string, deviceId: string, now = Date.now()): Promise<string[]> {
  if (!mongoose.isValidObjectId(orgId) || !mongoose.isValidObjectId(desktopId)) return []
  const key = `${orgId}:${desktopId}:${deviceId}`
  const last = proofTried.get(key)
  if (last !== undefined && Math.abs(now - last) < PROOF_EVERY_MS) return []
  proofTried.set(key, now)
  // Mend 2: no request's time limit reaches here (`outsideRequest`): the proof's queries carry it themselves.
  const till = await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }, { appVersion: 1, fiscalDeviceIds: 1 }).maxTimeMS(QUERY_TIME_LIMIT_MS).lean()
  if (!till?.appVersion || !(till.fiscalDeviceIds ?? []).some(id => String(id) === deviceId)) return []
  const its = { orgId, version: till.appVersion, $or: [{ 'passed.desktopId': till._id }, { 'turn.desktopId': till._id, 'turn.step': 'started' }] }
  for (let i = 0; i < TRIES; i++) {
    const was = await DesktopRollout.findOne(its).maxTimeMS(QUERY_TIME_LIMIT_MS).lean<IDesktopRollout>()
    // Mend 2: a proof that counts (`printerProven`) is never written over, nor this till's own; one of a till that did
    // not pass counts for nobody and gives way, written over only as it was read (mend 3: on `rev`).
    if (!was || printerProven(was, now) || same(was.printerProof?.desktopId, till._id)) return []
    // Mend 3 (ruling 2): `printerAnswered` only when the proof counts at this write.
    const freed = same(was.turn?.desktopId, till._id) && freedPass(was.turn, now)
    const counts = listed(was.passed, till._id) || freed
    const proof = { by: 'device_status', desktopId: till._id, deviceId, at: new Date(now) }
    const set = { printerAnswered: counts, printerProof: proof, ...(freed ? { turn: null } : {}) }
    if (!(await writeIf(was, set, freed ? passOfFreed(was.turn, now) : {}, {}, QUERY_TIME_LIMIT_MS))) continue
    if (!counts) {
      logger.info({ orgId, desktopId, deviceId, version: till.appVersion }, 'The turn: a printer answered under the version on the till that took it; it counts once that till passes')
      return []
    }
    logger.info({ orgId, desktopId, deviceId, version: till.appVersion }, 'The turn: a printer answered under the version on a till that passed it; the device tills that wait may go')
    // The waiters as they are after the write (`keepWaiting` moves no `rev`).
    const after = await DesktopRollout.findOne({ _id: was._id, orgId }, { waiting: 1 }).maxTimeMS(QUERY_TIME_LIMIT_MS).lean<IDesktopRollout>()
    return (after?.waiting ?? []).filter(w => w.reason === 'printer_unproven' && !same(w.desktopId, till._id)).map(w => String(w.desktopId))
  }
  return []
}
