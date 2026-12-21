import { Elysia } from 'elysia'
import { Desktop, FiscalDevice } from 'db/models'
import { deviceTurnTaken } from 'fiscal/device-turn'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { fiscalForwarding } from 'fiscal/fiscal-route'
import { receiptLeftOpen } from 'fiscal/receipt-left'
import { POD_ID, livePresence } from 'services/biz/fiscal-presence.service'
import { noteHubAnswering, tillSells, type TillSells } from 'services/biz/desktop/till-sells.service'

/**
 * #1286: "does this till sell", with the drivers' word on each device the till carries, asked of the process that
 * holds the device, as a request that names a device is sent there (FR-24.50). The cloud runs two; a master one.
 *
 * A receipt is open on a device, by the process that holds it (`receiptOpenHere`):
 * - while its turn is taken there (`device-turn.ts`): from the read of its counter to the close of the receipt, and
 *   while a document waits for it;
 * - and after a document that did not end cleanly (a command failed, aborted, its link cut, its answer lost), until a
 *   later document ends cleanly or a read that already happens says no receipt is open (`fiscal/receipt-left.ts`, by
 *   what the driver's commands said; no command is sent for this).
 * A holder that cannot be asked answers null, and the till counts as selling; so does an answer from a process that
 * says it does not hold the device (`here: false`).
 */

/** What the process that holds the device knows of a receipt open on it: its turn, and what its last document left. */
export function receiptOpenHere(deviceId: string): boolean {
  return deviceTurnTaken(deviceId) || receiptLeftOpen(deviceId)
}

/** How long a holder is given to answer. */
const ASK_MS = 3_000
export const RECEIPT_OPEN_PATH = '/api/fiscal-hop/receipt-open'

/**
 * Whether a receipt is open on the device, by the count of the process that holds it; null when it was not answered.
 * `signal`: a deadline of the caller's besides the hop's own (#1425: the turn's second question).
 */
export async function receiptOpenOn(orgId: string, deviceId: string, signal?: AbortSignal): Promise<boolean | null> {
  // ⚠ #1434 (item 2): the live presence row is read even for a device registered here: a registration left behind
  // (another process took its bridge over) is not the holder's count. Only a row of this process, or none, is.
  const device: any = await FiscalDevice.findOne({ _id: deviceId, orgId }, { deviceNumber: 1 }).lean()
  if (!device) return receiptOpenHere(deviceId)
  const row = await livePresence({ orgId, deviceNumber: String(device.deviceNumber) })
  const forwarding = fiscalForwarding()
  const self = forwarding?.self?.() ?? null
  // Held here, by an earlier run of this process at this address, or by nobody: this process's own count, which
  // also sees a document waiting here for a bridge that has just dropped.
  if (!row || row.podId === POD_ID || (!!self && row.podAddr === self)) return receiptOpenHere(deviceId)
  if (!forwarding || !row.podAddr) return null
  const deadline = signal ? AbortSignal.any([AbortSignal.timeout(ASK_MS), signal]) : AbortSignal.timeout(ASK_MS)
  const question = new Request(`${row.podAddr}${RECEIPT_OPEN_PATH}/${encodeURIComponent(deviceId)}`, { signal: deadline })
  const answer = await forwarding.forward(row.podAddr, question, null).catch(() => /* the holder did not answer: unknown, so the till sells */ null)
  if (!answer?.ok) return null
  const body: any = await answer.json().catch(() => /* not the holder's answer: unknown, as above */ null)
  // ⚠ A process that no longer holds the device (its bridge dropped, or moved since the presence row was read) knows
  // only its own commands: its "none open" is not the holder's. Unknown, so the till sells.
  if (body?.here === false) return null
  return typeof body?.open === 'boolean' ? body.open : null
}

/** The hub's answer for one till: the contract the turn reads (`TillSells`). Null when it is not an active till of the org. */
export function tillSellsHere(
  orgId: string, desktopId: string, opts: { servedBuild?: string | null; now?: number; cloud?: boolean; signal?: AbortSignal } = {},
): Promise<TillSells | null> {
  const { signal, ...rest } = opts
  return tillSells(orgId, desktopId, { ...rest, receiptOpen: (o, d) => receiptOpenOn(o, d, signal) })
}

/** The answer for every active till of the org: what the Desktops page shows beside each row. */
export async function tillSellsInOrg(orgId: string, opts: { servedBuild?: string | null } = {}): Promise<TillSells[]> {
  const rows: Array<{ _id: unknown }> = await Desktop.find({ orgId, status: 'active' }, { _id: 1 }).lean()
  const tills = await Promise.all(rows.map(r => tillSellsHere(orgId, String(r._id), opts)))
  return tills.filter((t): t is TillSells => !!t)
}

/**
 * The holder's side of the question. ⚠ It answers only a fiscal hop (`tunnel/hop.ts`, signed with a key every pod
 * derives from the app's secret and nothing outside them holds), and 404 to anything else: a public route in
 * `public-routes.ts` for that reason, authenticated by the hop. It says only whether a receipt is open.
 *
 * Its `onRequest` marks the hub's first answer since its start (row 40); a request hook is global to the app.
 */
export const fiscalHopController = new Elysia({ prefix: '/fiscal-hop' })
  .onRequest(() => { noteHubAnswering() })
  .get('/receipt-open/:deviceId', ({ params, request, status }) => {
    if (!fiscalForwarding()?.isHop(request)) return status(404, { message: 'Not found' })
    return { open: receiptOpenHere(params.deviceId), here: isDeviceConnected(params.deviceId) }
  })
