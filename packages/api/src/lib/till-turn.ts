import { Elysia, t } from 'elysia'
import { FiscalDevice, FiscalPresence } from 'db/models'
import { atRequestEnd, currentRequest } from 'db/home/request-context'
import { documentOnItsWay, giveYesPart, pageYesHolds, setTurnRefusal, takeYesPartBack, type TurnRefusal } from 'fiscal/device-turn'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { fiscalForwarding } from 'fiscal/fiscal-route'
import { receiptLeftOpen } from 'fiscal/receipt-left'
import { DEAD_MS, beatWithin, isOurs, livePresence } from 'services/biz/fiscal-presence.service'
import { deviceRefusal, tillRefusedBy } from 'services/biz/desktop/till-refusal'
import { turnQuiet } from 'services/biz/desktop/till-turn.service'
import { refusalWaits } from 'services/biz/desktop/till-turn-shut'
import { within, type YesParts } from 'services/biz/desktop/till-turn-confirm.service'
import { RegisterRefusal } from 'services/biz/cash-register/register.service'

/**
 * #1287, "The turn" (row 67): the refusal of a till's printing from the hub's yes at its second question until it says
 * `started`, or the turn comes back, and the yes itself, given by each process that holds one of its devices.
 *
 * - **At the device's turn** (`fiscal/device-turn.ts`): every document that prints takes the turn, and the turn reads
 *   the yes the rollout's record keeps (`deviceRefusal`, installed here), before anything reaches the device.
 * - **At the doors** (`assertTillNotUpdating`, beside the printer check in `cash-register-till.ts`): a sale, a storno,
 *   a counter receipt and a counter refund, before anything is written, by the device the request prints on and, behind
 *   a shop's server, by the till whose token its window's proxy stamps on it (`via: lan:<desktopId>`).
 * - **The yes** (`yesParts`): each device's part from the process that holds it, as a request that names a device is
 *   sent there (FR-24.50), given in the same step in which its turn shows no receipt open (`giveYesPart`). A device
 *   held by no process is given its part here, and the record already refuses it wherever its bridge comes back: the
 *   confirm keeps its part there (`turn.parts`) before it asks anyone (#1425, item 3). A device whose row of another
 *   process went stale only just now gets no part here (mend 3, F5): that process may still print on it, and only its
 *   own look can say there is no receipt open.
 * - Every read and hop of the yes is bounded by what is left of the confirm's budget (`left`, mend 3, F1), on the
 *   server (`maxTimeMS`) and in this process (`within`, the hop's signal; #1425, item 1): a part is asked for only
 *   while the record can still keep the yes inside every part's life.
 */

/** The device's turn reads the record's word, bounded on the server by the turn's own deadline (#1434, N6). */
export const refusalOfRecord: TurnRefusal = (deviceId, maxTimeMS) => deviceRefusal(deviceId, Date.now(), maxTimeMS)
setTurnRefusal(refusalOfRecord)

/** The words a refused door says: the till is updating. */
export const TILL_UPDATING = {
  code: 'till_updating',
  message: 'This till is updating. Nothing was written and nothing printed; try again in a minute, once it is back.',
  waits: false,
} as const
/** #1540: the same refusal once the update's 2 minutes are over: only the till's word or an admin ends it. */
export const TILL_UPDATE_WAITS = {
  code: 'till_updating',
  message: 'This till waits for its update to be ended. Nothing was written and nothing printed. If it does not sell again within a few minutes, an administrator can release its devices on the Desktops page.',
  waits: true,
} as const

/** The till whose token a request through a shop's server carries (its window's proxy stamps it), or none. */
function tillOfRequest(): string | undefined {
  const via = currentRequest()?.via
  return via?.startsWith('lan:') ? via.slice(4) : undefined
}

/**
 * A door that would print refuses, before anything is written, while the till that carries the device it prints on,
 * or whose token the request carries, is in its update.
 *
 * #1545: a document it lets through is on its way to the device until its request ends: no yes is given meanwhile, or
 * the document would be written and its print refused. Marked before the look; a door that refuses takes its mark off.
 */
export async function assertTillNotUpdating(orgId: string, deviceId: string | undefined): Promise<void> {
  const desktopId = tillOfRequest()
  if (!deviceId && !desktopId) return
  const over = deviceId ? documentOnItsWay(deviceId) : () => {}
  let refused: string | null = 'unread'
  try {
    // FR-20.129: the yes to a page that reloads is this process's own, as the device is.
    if (deviceId && pageYesHolds(deviceId)) throw new RegisterRefusal(409, { ...TILL_UPDATING })
    refused = await tillRefusedBy(orgId, { deviceId, desktopId })
  } finally {
    // Outside a request nothing would take the mark off.
    if (refused || !atRequestEnd(over)) over()
  }
  if (!refused) return
  const waits = await refusalWaits(orgId, { deviceId, desktopId }, turn => turnQuiet(turn, Date.now()))
  throw new RegisterRefusal(409, { ...(waits ? TILL_UPDATE_WAITS : TILL_UPDATING) })
}

const ASK_MS = 3_000
export const TURN_YES_PATH = '/api/fiscal-hop/turn-yes'
export const TURN_YES_BACK_PATH = '/api/fiscal-hop/turn-yes-back'

/**
 * B56 mend 3 (F5): a device whose row of ANOTHER process stopped being live this recently may still be printing there
 * (a process slow to heartbeat, a pod being replaced): no part is given here for it, and the yes is `busy`. Twice the
 * presence's own window (`DEAD_MS`, 20 s). The handover of two APIs (B52) has no overlap of its own yet; when it has
 * one, the longer of the two goes here.
 */
export const STALE_HOLDER_MS = 2 * DEAD_MS

/** The deadline of one read or hop: the hop's own, or what is left of the confirm's budget, whichever is shorter. */
const bound = (left: () => number) => Math.max(1, Math.min(ASK_MS, Math.floor(left())))

/**
 * The process that holds the device, when it is another: its address. Null when this process answers for it. Each of
 * its reads has the hop's own deadline, cut to what is left of the confirm's budget (mend 2, N2; mend 3, F1): a read
 * that runs past it fails, and the yes is not given. `busy`: another process held it until just now (mend 3, F5), or
 * who holds it cannot be said.
 *
 * ⚠ #1434 (item 2): the device's live presence row is read even when the device is registered here: a registration
 * left behind (its bridge taken over by another process, this one not told yet) is not the holder's word. The row
 * says who holds it; only a row of this process, or none, makes it this process's part.
 */
async function holderElsewhere(orgId: string, deviceId: string, left: () => number = () => ASK_MS): Promise<{ addr: string } | null | 'busy'> {
  const device = await within(FiscalDevice.findOne({ _id: deviceId, orgId }, { deviceNumber: 1 }).maxTimeMS(bound(left)).lean().exec(), left)
  if (!device) return null
  const row = await within(livePresence({ orgId, deviceNumber: String(device.deviceNumber) }, { maxTimeMS: bound(left) }), left)
  const forwarding = fiscalForwarding()
  const self = forwarding?.self?.() ?? null
  const mine = (r: { podId: string; podAddr?: string | null }) => isOurs(r, self)
  if (!row) {
    // No live row: granted here only when no other process's row went stale within `STALE_HOLDER_MS`.
    const recent = await within(FiscalPresence.findOne(
      { orgId, deviceNumber: String(device.deviceNumber), ...beatWithin(STALE_HOLDER_MS) },
      { podId: 1, podAddr: 1 },
    ).maxTimeMS(bound(left)).lean().exec(), left)
    return recent && !mine(recent) ? 'busy' : null
  }
  if (mine(row)) return null
  if (!forwarding || !row.podAddr) return 'busy'
  return { addr: row.podAddr }
}

async function hop(addr: string, path: string, name: string, left: () => number = () => ASK_MS): Promise<any> {
  const forwarding = fiscalForwarding()
  if (!forwarding) return null
  const request = new Request(`${addr}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(bound(left)),
  })
  const answer = await forwarding.forward(addr, request, null).catch(() => /* the holder did not answer */ null)
  if (!answer?.ok) return null
  return answer.json().catch(() => /* not the holder's answer */ null)
}

/** This process's part: given only when no receipt is open and no turn is taken on the device here. */
function partHere(deviceId: string, name: string): boolean {
  return giveYesPart(deviceId, name, receiptLeftOpen(deviceId))
}

/**
 * Each device's part of the yes, from the process that holds it. `receipt_open`: the process that holds a device said
 * no (a receipt open, a document printing). `busy`: no one could say in time, or another process held it until just
 * now: nothing is known to print, but nothing is known not to.
 */
export const yesParts: YesParts = {
  async give(orgId, deviceIds, name, left = () => ASK_MS) {
    const given: string[] = []
    for (const deviceId of deviceIds) {
      if (left() <= 0) return { ok: false, given, reason: 'busy' }
      const holder = await holderElsewhere(orgId, deviceId, left).catch(() => /* a read past its deadline cannot say who holds it: no yes */ 'busy' as const)
      let yes = false
      let reason: 'receipt_open' | 'busy' = 'receipt_open'
      if (holder === null) yes = partHere(deviceId, name)
      else if (holder === 'busy') reason = 'busy'
      else {
        const body = await hop(`${holder.addr}`, `${TURN_YES_PATH}/${encodeURIComponent(deviceId)}`, name, left)
        // ⚠ A process that no longer holds the device knows only its own commands: no yes from it.
        yes = body?.yes === true && body?.here === true
        if (!yes && !(body?.here === true)) reason = 'busy'
      }
      if (!yes) return { ok: false, given, reason }
      given.push(deviceId)
    }
    return { ok: true, given }
  },
  async takeBack(orgId, deviceIds, name) {
    // #1425: this process's parts first, all in one synchronous step: the confirm does not wait for what follows.
    for (const deviceId of deviceIds) takeYesPartBack(deviceId, name)
    for (const deviceId of deviceIds) {
      const holder = await holderElsewhere(orgId, deviceId).catch(() => /* its part ages out by itself (YES_PART_MS) */ null)
      if (holder && holder !== 'busy') await hop(holder.addr, `${TURN_YES_BACK_PATH}/${encodeURIComponent(deviceId)}`, name)
    }
  },
}

/**
 * The holder's side of the yes. ⚠ It answers only a fiscal hop (an HMAC every pod derives from the app's secret), and
 * 404 to anything else: public routes in `public-routes.ts` for that reason, authenticated by the hop.
 */
export const turnHopController = new Elysia({ prefix: '/fiscal-hop' })
  .post('/turn-yes/:deviceId', ({ params, body, request, status }) => {
    if (!fiscalForwarding()?.isHop(request)) return status(404, { message: 'Not found' })
    const here = isDeviceConnected(params.deviceId)
    return { yes: here && partHere(params.deviceId, body.name), here }
  }, { body: t.Object({ name: t.String({ maxLength: 64 }) }) })
  .post('/turn-yes-back/:deviceId', ({ params, body, request, status }) => {
    if (!fiscalForwarding()?.isHop(request)) return status(404, { message: 'Not found' })
    takeYesPartBack(params.deviceId, body.name)
    return { ok: true }
  }, { body: t.Object({ name: t.String({ maxLength: 64 }) }) })
