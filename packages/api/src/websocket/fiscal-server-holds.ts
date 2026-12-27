import { randomUUID } from 'crypto'
import { FiscalDevice } from 'db/models'
import { homeScope } from 'db/home/home'
import { buildConnectionConfig, connectDevice, disconnectDevice, isDeviceConnected } from 'fiscal/fiscal-device.service'
import { deviceTurn } from 'fiscal/device-turn'
import { FiscalTargetError } from 'fiscal/tcp-target'
import { getRepos } from 'services/context'
import { DEAD_MS, claimPresence, freeRowsOfTheGone, heartbeatPresence, holderIsGone, releasePresence } from 'services/biz/fiscal-presence.service'
import { logger } from 'services/logger'
import { FISCAL_STOP_WAIT_MS, isStopping } from '../front/graceful-stop.js'
import { podAddr } from '../tunnel/pod.js'

/**
 * FR-24.45: devices THIS pod opened itself over TCP (`kind: 'server'`). They hold a row like any
 * bridge, so a sibling pod does not open the same device and the device lists say who has it.
 *
 * (Moved out of `fiscal-bridge.ts` unchanged, which is over the FR-32.26 line budget: the bridge's
 * heartbeat and its graceful stop still drive these, through `heartbeatServerHolds` and
 * `releaseAllServerDevices`.)
 */
const serverHolds = new Map<string, { orgId: string; deviceNumber: string; deviceId: string; connId: string }>()

const holdKey = (orgId: string, deviceNumber: string) => `${orgId}:${deviceNumber}`

/**
 * Claim a device the server is about to open. Null when it is free; when not, its holder: its label, and its kind (a
 * holder of kind `server` is another process's API, this one's being the same principal).
 */
export async function holdServerDevice(d: { orgId: string; deviceNumber: string; deviceId: string; label: string }): Promise<{ label: string; kind: string; podId: string; connId: string } | null> {
  const key = holdKey(d.orgId, d.deviceNumber)
  const connId = serverHolds.get(key)?.connId ?? randomUUID()
  const claim = await claimPresence(
    { orgId: d.orgId, deviceNumber: d.deviceNumber, deviceId: d.deviceId },
    { kind: 'server', label: d.label },
    { connId, podAddr: podAddr() },
  )
  if (!claim.ok) return { label: claim.holder.label, kind: claim.holder.kind, podId: claim.holder.podId, connId: claim.holder.connId }
  serverHolds.set(key, { orgId: d.orgId, deviceNumber: d.deviceNumber, deviceId: d.deviceId, connId })
  return null
}

/** Let go of a device the server opened. */
export async function releaseServerDevice(orgId: string, deviceNumber: string): Promise<void> {
  const key = holdKey(orgId, deviceNumber)
  const hold = serverHolds.get(key)
  if (!hold) return
  serverHolds.delete(key)
  await releasePresence({ orgId, deviceNumber }, hold.connId).catch(() => /* its row stops counting by itself within DEAD_MS */ undefined)
}

/** Let go of every device the server opened: the graceful stop (`closeAllBridges`). */
export async function releaseAllServerDevices(): Promise<void> {
  for (const hold of [...serverHolds.values()]) await releaseServerDevice(hold.orgId, hold.deviceNumber)
}

/** The heartbeat of the rows these devices hold. One that is no longer this pod's is closed here. */
export async function heartbeatServerHolds(): Promise<void> {
  if (!serverHolds.size) return
  const holds = [...serverHolds.values()]
  for (const lost of await heartbeatPresence(holds)) {
    const hold = holds.find(h => h.connId === lost.connId)
    if (!hold) continue
    serverHolds.delete(holdKey(hold.orgId, hold.deviceNumber))
    logger.warn({ deviceNumber: hold.deviceNumber, reason: lost.reason }, 'A server-opened fiscal device was taken by another holder')
    await disconnectDevice(hold.deviceId).catch(() => /* it logs its own failure; the device is another holder's now */ undefined)
    // B51: another holder has it now: no start of the server opens it again.
    await forgetServerHeld(hold.deviceId, hold.orgId).catch((e: any) => logger.warn({ deviceNumber: hold.deviceNumber, error: e?.message }, 'The mark that the server holds a fiscal device could not be removed'))
  }
}

// ── B51 step 4 (row 94): the devices the server holds over TCP, opened again by the API that serves next ──────────
//
// A printer on the shop's network that the API holds itself (`connectionType: 'tcp'`, opened by a person's Connect) is
// let go by the API's stop (`closeAllBridges`), and until B51 only a person's Connect opened it again: after an update's
// handover, or any restart, every sale on it was refused, or booked with no receipt, until somebody pressed Connect. So
// the device's document keeps that the server holds it (`FiscalDevice.serverHeldAt`, a field of the node), and the API
// that serves next opens it again by itself: an API told to serve marks it as lost at once, so a sale that reaches it
// first waits for it (`fiscal/bridge-hold.ts`), and opens it after its word that it serves; an API at a start that is not
// a standby opens it once no live presence row of another process holds it.

/** B51: the device is no longer the server's to open again: a Disconnect, a failed Connect, another holder, an edit. */
export function forgetServerHeld(deviceId: string, orgId: string): Promise<unknown> {
  return getRepos().fiscalDevices.updateInOrg(deviceId, orgId, {}, { serverHeldAt: { $exists: true } }, { unset: ['serverHeldAt'] })
}

/**
 * B51: the API told to serve marks each device its server held over TCP as LOST, when it is told (the design's step 10):
 * the API before it let it go, and a sale that reaches this one before the device is open again waits up to 5 s for it,
 * as for a bridge lost (`bridgeLostAt`, `fiscal/bridge-hold.ts`). Only the orgs whose home is here. How many it marked.
 */
export async function markServerHeldLost(now = new Date()): Promise<number> {
  const res = await FiscalDevice.updateMany(
    { serverHeldAt: { $exists: true }, connectionType: 'tcp', isActive: true, ...(await homeScope()) },
    { $set: { bridgeLostAt: now } },
  ).exec()
  return res.modifiedCount
}

/**
 * FR-20.136: what the API before left behind, before this one takes a request: the devices the server held over TCP are
 * lost until they are opened again, and those of the bridges that an API ended hard still held are lost too, its rows freed
 * (`freeRowsOfTheGone`, which asks of each row whether its process is known to be gone). At a start before the port opens,
 * and at a standby's serve before its word. On a master alone (the caller asks). Never throws: what fails lapses by itself.
 */
export async function devicesOfTheGoneAreLost(): Promise<void> {
  await markServerHeldLost()
    .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'The fiscal devices the server held could not be marked as lost'))
  await freeRowsOfTheGone()
    .then(freed => { if (freed) logger.info({ freed }, 'The fiscal devices of an API that is gone are lost, and its presence rows freed') })
    .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'The presence rows of an API that is gone could not be freed: they lapse by themselves'))
}

/** What became of each device {@link reopenServerHeld} found marked. */
export type ReopenOutcome = 'opened' | 'held-elsewhere' | 'not-tcp' | 'inactive' | 'gone' | 'refused' | 'failed' | 'stopping'

/**
 * #1448: how long the reopen waits for a device another SERVER process holds (a live presence row of kind `server`), from
 * its start: the API before it, which holds its devices until its stop lets them go. That stop waits for a fiscal
 * operation in flight up to {@link FISCAL_STOP_WAIT_MS} (1710 s, B44) and its supervisor ends it 15 s after that
 * (`packages/server/src/config.rs#api_fiscal_grace`, 1725 s), heartbeating its rows until then; a row of an API ended
 * there lapses {@link DEAD_MS} after its last heartbeat; and one more `DEAD_MS` for the stop being asked after this API's
 * word, which this wait follows. 1765 s: past it the holder is not an API that is stopping, and the device is left to it
 * with its mark, which the next start reads again.
 */
export const SERVER_HOLDER_WAIT_MS = FISCAL_STOP_WAIT_MS + 15_000 + 2 * DEAD_MS

/**
 * B51: open again each device the server held over TCP, as a person's Connect opens it, with that route's checks and one
 * more: the device is active (which the route does not refuse) and still TCP (else its mark is removed), no other holder
 * has it (`holdServerDevice`), and its address is one the server may reach (`connectDevice` asks
 * `resolveFiscalTcpTarget`).
 *
 * The wait for its holder (#1448): a presence row an ended process left lapses within `DEAD_MS`, which is `waitMs`; a
 * holder of kind `server` is the API before this one, which lets the device go only at the end of its stop: waited for
 * up to `serverWaitMs` ({@link SERVER_HOLDER_WAIT_MS}), the device opened once that row goes, and still held then, it is
 * left to it WITH its mark. FR-20.127: one of kind `server` whose process is known to be gone (`holderIsGone`: it was ended
 * hard, with its connection to the device) is not waited for: its row is taken away. Another holder still there after `waitMs` is a person's: left to it, its mark removed. A
 * stop of this process ends the wait (`stopping`, the mark kept).
 *
 * ⚠ The list is read once, and a device may be opened long after: once held, each is READ AGAIN in the device's turn,
 * and opened only if it is still marked, active, over TCP and of an org whose home is here, with its address as it is
 * now. One a person deactivated, disconnected or moved off TCP, or whose org moved, meanwhile is `gone`: its hold let go,
 * its mark left as that write left it (B51 mend 1).
 *
 * ⚠ #1448: the open, and the write that says it is `online`, are in the device's turn (`deviceTurn`, `printsNothing`), as
 * are a person's Connect and Disconnect and a deactivation (`fiscal-device.controller.ts`): none of theirs lands between
 * this re-read, the open and that write. And the write is made only if the device is still marked, active, over TCP and
 * of a home org (another process's Disconnect or deactivation takes no turn here): else what was opened is closed and
 * let go (`gone`).
 *
 * ⚠ A device that does not open is NOT marked `error`, which would refuse every sale on it: its mark stays, the next
 * start tries again, and until then it waits for a person's Connect, as after any restart before B51. Never throws.
 */
export async function reopenServerHeld(o: { waitMs?: number; serverWaitMs?: number; pollMs?: number; stopping?: () => boolean } = {}): Promise<Array<{ deviceNumber: string; outcome: ReopenOutcome }>> {
  const started = Date.now()
  const deadline = started + (o.waitMs ?? DEAD_MS)
  const serverDeadline = started + (o.serverWaitMs ?? SERVER_HOLDER_WAIT_MS)
  const stopping = o.stopping ?? isStopping
  const out: Array<{ deviceNumber: string; outcome: ReopenOutcome }> = []
  let devices: any[]
  try {
    // Only the orgs whose home is here: a device of another's is that home's to open (FR-20.5).
    devices = await FiscalDevice.find({ serverHeldAt: { $exists: true }, ...(await homeScope()) }).lean().exec()
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'The fiscal devices the server held could not be read: none is opened again')
    return out
  }
  const said = (d: any, outcome: ReopenOutcome, extra: Record<string, unknown> = {}) => {
    out.push({ deviceNumber: String(d.deviceNumber), outcome })
    logger[outcome === 'opened' ? 'info' : 'warn']({ deviceNumber: String(d.deviceNumber), outcome, ...extra }, 'A fiscal device the server held over TCP, at its start')
  }
  let waiting: Array<{ d: any; until: number }> = []
  for (const d of devices) {
    const orgId = String(d.orgId)
    try {
      if (d.connectionType !== 'tcp' || !d.isActive) {
        await forgetServerHeld(String(d._id), orgId)
        said(d, d.isActive ? 'not-tcp' : 'inactive')
        continue
      }
      waiting.push({ d, until: deadline })
    } catch (e: any) {
      said(d, 'failed', { error: e?.message })
    }
  }
  for (;;) {
    const still: Array<{ d: any; until: number }> = []
    for (const { d } of waiting) {
      const orgId = String(d.orgId)
      const deviceNumber = String(d.deviceNumber)
      if (stopping()) {
        said(d, 'stopping')
        continue
      }
      try {
        const hold = () => holdServerDevice({ orgId, deviceNumber, deviceId: String(d._id), label: d.name || 'the server' })
        let heldBy = await hold()
        if (heldBy?.kind === 'server' && holderIsGone(heldBy) && await releasePresence({ orgId, deviceNumber }, heldBy.connId)) heldBy = await hold()
        if (heldBy) {
          // #1448: another process's API keeps it until its stop lets it go: waited for longer, and never forgotten.
          const server = heldBy.kind === 'server'
          const until = server ? serverDeadline : deadline
          if (Date.now() < until) still.push({ d, until })
          else if (server) said(d, 'held-elsewhere', { heldBy: heldBy.label, kind: heldBy.kind, markKept: true })
          else {
            await forgetServerHeld(String(d._id), orgId)
            said(d, 'held-elsewhere', { heldBy: heldBy.label, kind: heldBy.kind })
          }
          continue
        }
        const { outcome, error } = await openHeld(d)
        said(d, outcome, error ? { error } : {})
      } catch (e: any) {
        // Whatever failed before the open: the hold goes, the mark stays.
        await releaseServerDevice(orgId, deviceNumber)
        said(d, 'failed', { error: e?.message })
      }
    }
    if (!still.length) return out
    waiting = still
    const next = Math.min(...still.map(w => w.until))
    await new Promise(r => setTimeout(r, Math.max(0, Math.min(o.pollMs ?? 1_000, next - Date.now()))))
  }
}

/**
 * #1448: one held device, in its turn: read again, opened, and written `online` only if it is still the server's to open.
 * Its hold is let go on every way out but `opened`. Throws only before the open (the caller lets the hold go).
 */
function openHeld(d: any): Promise<{ outcome: ReopenOutcome; error?: string }> {
  const id = String(d._id)
  const orgId = String(d.orgId)
  const deviceNumber = String(d.deviceNumber)
  // What it must still be, read before the open and written with the `online`. The org and the home scope under `$and`:
  // the scope is an `orgId` condition, which a spread would put in its place.
  const stillOurs = async () => ({ serverHeldAt: { $exists: true }, isActive: true, connectionType: 'tcp', $and: [{ orgId: d.orgId }, await homeScope()] })
  return deviceTurn(id, async () => {
    // Read again, held and in the turn: what the wait may have changed (a deactivation, a Disconnect, an edit off TCP, a
    // move, an address).
    const now: any = await FiscalDevice.findOne({ _id: d._id, ...(await stillOurs()) }).lean().exec()
    if (!now) {
      await releaseServerDevice(orgId, deviceNumber)
      return { outcome: 'gone' }
    }
    // A person's Connect in this process opened it meanwhile (its turn came first): it is open, not opened twice.
    if (!isDeviceConnected(id)) {
      try {
        await connectDevice(id, now.manufacturer, buildConnectionConfig(now.connectionType, now.connectionParams || {}))
      } catch (e: any) {
        await releaseServerDevice(orgId, deviceNumber)
        return { outcome: e instanceof FiscalTargetError ? 'refused' : 'failed', error: e?.message }
      }
    }
    let written: unknown = null
    let error: string | undefined
    try {
      written = await getRepos().fiscalDevices.updateInOrg(id, orgId, { status: 'online', lastCommunicationAt: new Date() }, await stillOurs())
    } catch (e: any) {
      // The home's guard, or a database that does not answer: not written, so not kept open.
      error = e?.message
    }
    if (written) return { outcome: 'opened' }
    // Changed by a write this turn does not hold off (another process's Disconnect or deactivation, a move): let go.
    await disconnectDevice(id)
    await releaseServerDevice(orgId, deviceNumber)
    return { outcome: 'gone', ...(error ? { error } : {}) }
  }, { printsNothing: true })
}
