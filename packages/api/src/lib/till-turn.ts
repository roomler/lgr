import { Elysia, t } from 'elysia'
import { FiscalDevice } from 'db/models'
import { currentRequest } from 'db/home/request-context'
import { giveYesPart, setTurnRefusal, takeYesPartBack } from 'fiscal/device-turn'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { fiscalForwarding } from 'fiscal/fiscal-route'
import { receiptLeftOpen } from 'fiscal/receipt-left'
import { POD_ID, livePresence } from 'services/biz/fiscal-presence.service'
import { deviceRefusedBy, tillRefusedBy, type YesParts } from 'services/biz/desktop/till-turn.service'
import { RegisterRefusal } from 'services/biz/cash-register/register.service'

/**
 * #1287, "The turn" (row 67): the refusal of a till's printing from the hub's yes at its second question until it says
 * `started`, or the turn comes back, and the yes itself, given by each process that holds one of its devices.
 *
 * - **At the device's turn** (`fiscal/device-turn.ts`): every document that prints takes the turn, and the turn reads
 *   the yes the rollout's record keeps (`deviceRefusedBy`, installed here), before anything reaches the device.
 * - **At the doors** (`assertTillNotUpdating`, beside the printer check in `cash-register-till.ts`): a sale, a storno,
 *   a counter receipt and a counter refund, before anything is written, by the device the request prints on and, behind
 *   a shop's server, by the till whose token its window's proxy stamps on it (`via: lan:<desktopId>`).
 * - **The yes** (`yesParts`): each device's part from the process that holds it, as a request that names a device is
 *   sent there (FR-24.50), given in the same step in which its turn shows no receipt open (`giveYesPart`). A device
 *   held by no process is given its part here: the record refuses it wherever its bridge comes back.
 */

setTurnRefusal(deviceId => deviceRefusedBy(deviceId))

/** The words a refused door says: the till is updating. */
export const TILL_UPDATING = {
  code: 'till_updating',
  message: 'This till is updating. Nothing was written and nothing printed; try again in a minute, once it is back.',
} as const

/** The till whose token a request through a shop's server carries (its window's proxy stamps it), or none. */
function tillOfRequest(): string | undefined {
  const via = currentRequest()?.via
  return via?.startsWith('lan:') ? via.slice(4) : undefined
}

/**
 * A door that would print refuses, before anything is written, while the till that carries the device it prints on,
 * or whose token the request carries, is in its update.
 */
export async function assertTillNotUpdating(orgId: string, deviceId: string | undefined): Promise<void> {
  const desktopId = tillOfRequest()
  if (!deviceId && !desktopId) return
  if (await tillRefusedBy(orgId, { deviceId, desktopId })) throw new RegisterRefusal(409, { ...TILL_UPDATING })
}

const ASK_MS = 3_000
export const TURN_YES_PATH = '/api/fiscal-hop/turn-yes'
export const TURN_YES_BACK_PATH = '/api/fiscal-hop/turn-yes-back'

/**
 * The process that holds the device, when it is another: its address. Null when this process answers for it. Each of
 * its reads has the hop's own deadline (mend 2, N2): a read that runs past it fails, and the yes is not given.
 */
async function holderElsewhere(orgId: string, deviceId: string): Promise<{ addr: string } | null | 'unknown'> {
  if (isDeviceConnected(deviceId)) return null
  const device = await FiscalDevice.findOne({ _id: deviceId, orgId }, { deviceNumber: 1 }).maxTimeMS(ASK_MS).lean()
  if (!device) return null
  const row = await livePresence({ orgId, deviceNumber: String(device.deviceNumber) }, { maxTimeMS: ASK_MS })
  const forwarding = fiscalForwarding()
  const self = forwarding?.self?.() ?? null
  if (!row || row.podId === POD_ID || (!!self && row.podAddr === self)) return null
  if (!forwarding || !row.podAddr) return 'unknown'
  return { addr: row.podAddr }
}

async function hop(addr: string, path: string, name: string): Promise<any> {
  const forwarding = fiscalForwarding()
  if (!forwarding) return null
  const request = new Request(`${addr}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(ASK_MS),
  })
  const answer = await forwarding.forward(addr, request, null).catch(() => /* the holder did not answer */ null)
  if (!answer?.ok) return null
  return answer.json().catch(() => /* not the holder's answer */ null)
}

/** This process's part: given only when no receipt is open and no turn is taken on the device here. */
function partHere(deviceId: string, name: string): boolean {
  return giveYesPart(deviceId, name, receiptLeftOpen(deviceId))
}

/** Each device's part of the yes, from the process that holds it. */
export const yesParts: YesParts = {
  async give(orgId, deviceIds, name) {
    const given: string[] = []
    for (const deviceId of deviceIds) {
      const holder = await holderElsewhere(orgId, deviceId).catch(() => /* a read past its deadline cannot say who holds it: no yes */ 'unknown' as const)
      let yes = false
      if (holder === null) yes = partHere(deviceId, name)
      else if (holder !== 'unknown') {
        const body = await hop(`${holder.addr}`, `${TURN_YES_PATH}/${encodeURIComponent(deviceId)}`, name)
        // ⚠ A process that no longer holds the device knows only its own commands: no yes from it.
        yes = body?.yes === true && body?.here === true
      }
      if (!yes) return { ok: false, given }
      given.push(deviceId)
    }
    return { ok: true, given }
  },
  async takeBack(orgId, deviceIds, name) {
    for (const deviceId of deviceIds) {
      takeYesPartBack(deviceId, name)
      const holder = await holderElsewhere(orgId, deviceId).catch(() => /* its part ages out by itself (YES_PART_MS) */ null)
      if (holder && holder !== 'unknown') await hop(holder.addr, `${TURN_YES_BACK_PATH}/${encodeURIComponent(deviceId)}`, name)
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
