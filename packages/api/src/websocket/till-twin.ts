import { randomUUID } from 'node:crypto'
import { Elysia, t } from 'elysia'
import { fiscalForwarding } from 'fiscal/fiscal-route'
import type { PrinterHolder } from 'fiscal/fiscal-device.service'
import { isOurs, livePresence, noteTwoPcs } from 'services/biz/fiscal-presence.service'
import { moment, since, type Moment } from 'services/biz/hot-path-key'
import { logger } from 'services/logger'
import type { BridgeRefusal, HeldBridge, HubOfBridges } from './fiscal-bridge-device.js'

/**
 * #1649: two PCs with one till's identity (a copied disk) took the printer from each other again and again, and cut each other's
 * receipts, since a till that connects again takes its own device over at once.
 *
 * So the connection that has the device is asked first whether anybody is there. A shell opens its next connection only once it has
 * let go of the one before, so one that still answers is another PC's: it keeps the printer, and the one that asks is refused with
 * `bridge_in_use`, which every shell tries again after 2, 4, 8 … 60 s. One whose till is gone answers nothing, and its till has the
 * printer after `IDLE_MS`. No number is counted, so a till that reconnects ten times in a row is never kept off for that.
 *
 * ⚠ The question is a command with an empty frame: every shell that ever carried a printer answers it by its id, with an error,
 * before it touches the port (`bridge.rs#relay`). Not a WebSocket ping: the framework keeps back what a pong carries, and one to an
 * earlier ping, late on a bad line, would read as another PC. ⚠ It is answered between two commands only: hence `BUSY_MS`.
 * ⚠ A till's alone. A page opens its next connection while the one before is still up (`requestPort` on the red chip).
 */
export const IDLE_MS = 1_000
export const BUSY_MS = 3_000
/** What the process that has the connection is given to answer, its own wait included. */
const THERE_MS = BUSY_MS + 1_000

export const TWO_PCS: BridgeRefusal = {
  message: 'Another computer is connected as this same till, and has this fiscal device. Close LGR Desktop on the computer the printer is not plugged into.',
  code: 'bridge_in_use',
}

const questions = new Map<string, () => void>()
/** An answer to a command came. ⚠ By the question's own id, which only that socket was sent: one to an earlier question says nothing of now. */
export const heardFrom = (commandId: string): void => questions.get(commandId)?.()

/** Whether whoever is at the other end of this socket is still there. */
function answers(ws: { send(text: string): unknown }, withinMs: number): Promise<boolean> {
  const commandId = randomUUID()
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise<boolean>(resolve => {
    timer = setTimeout(resolve, withinMs, false)
    questions.set(commandId, () => resolve(true))
    try { ws.send(JSON.stringify({ type: 'fiscal:command', commandId, frame: '', probe: true })) } catch { /* the socket is gone */ resolve(false) }
  }).finally(() => { clearTimeout(timer); questions.delete(commandId) })
}

let hub: HubOfBridges | null = null
/** The bridges of this process (`fiscal-bridge.ts`), set there. */
export function setTwinHub(its: HubOfBridges): void {
  hub = its
}

/** Whether a PC connected here as this till has the device and answers. */
async function answersHere(desktopId: string, deviceId: string): Promise<boolean> {
  const held: HeldBridge | undefined = hub?.of(deviceId)
  if (!hub || !held || held.holder?.desktopId !== desktopId) return false
  return answers(held.ws, hub.commandOut(held) ? BUSY_MS : IDLE_MS)
}

export const TILL_ANSWERS_PATH = '/api/fiscal-hop/till-answers'
/** The same of the process that has the device, where that is another. One that cannot be asked, or is an older version, says no. */
async function answersThere(till: PrinterHolder, deviceId: string, deviceNumber: string): Promise<boolean> {
  const forwarding = fiscalForwarding()
  if (!forwarding) return false
  const row = await livePresence({ orgId: till.orgId, deviceNumber })
  if (!row?.podAddr || isOurs(row, forwarding.self?.() ?? null)) return false
  const question = new Request(`${row.podAddr}${TILL_ANSWERS_PATH}/${encodeURIComponent(deviceId)}?till=${encodeURIComponent(till.desktopId)}`, { signal: AbortSignal.timeout(THERE_MS) })
  const answer = await forwarding.forward(row.podAddr, question, null).catch(() => /* not reached: nobody answers there */ null)
  if (!answer?.ok) return false
  const body = await answer.json().catch(() => /* not that process's answer */ null) as { answers?: unknown } | null
  return body?.answers === true
}

/** When each two were last refused. The PC that is refused asks again once a minute, so the log says it once while that lasts. */
const refused = new Map<string, Moment>()
const AGAIN_MS = 180_000

/** Whether another PC, connected as this same till, has the device now. Asked by the claim of a later connection (`claimPresence`). */
export async function anotherPcHas(till: PrinterHolder, deviceId: string, deviceNumber: string): Promise<boolean> {
  const its = `${till.desktopId}:${deviceId}`
  if (!await answersHere(till.desktopId, deviceId) && !await answersThere(till, deviceId, deviceNumber)) return false
  const last = refused.get(its)
  if (!last || since(last) > AGAIN_MS) logger.warn({ ...till, deviceId, deviceNumber }, 'Fiscal bridge refused: two computers are connected as this one till. The one that has the printer keeps it; the other tries again each minute, and that is not logged')
  refused.set(its, moment())
  await noteTwoPcs({ orgId: till.orgId, deviceNumber }, till.desktopId)
    .catch(err => logger.warn({ err, ...till, deviceNumber }, 'That two computers are connected as one till could not be kept for the Desktops page'))
  return true
}

/** The holder's side. ⚠ It answers only a fiscal hop, 404 to anything else (`public-routes.ts`), as `till-receipts.ts` does. */
export const tillTwinHopController = new Elysia({ prefix: '/fiscal-hop' })
  .get('/till-answers/:deviceId', async ({ params, query, request, status }) => {
    if (!fiscalForwarding()?.isHop(request)) return status(404, { message: 'Not found' })
    return { answers: await answersHere(query.till, params.deviceId) }
  }, { query: t.Object({ till: t.String({ maxLength: 64 }) }) })
