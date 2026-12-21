import { randomUUID } from 'crypto'
import { FiscalDevice } from 'db/models'
import { homeScope } from 'db/home/home'
import { buildConnectionConfig, connectDevice, disconnectDevice } from 'fiscal/fiscal-device.service'
import { FiscalTargetError } from 'fiscal/tcp-target'
import { getRepos } from 'services/context'
import { DEAD_MS, claimPresence, heartbeatPresence, releasePresence } from 'services/biz/fiscal-presence.service'
import { logger } from 'services/logger'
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

/** Claim a device the server is about to open. Null when it is free; the holder's label when not. */
export async function holdServerDevice(d: { orgId: string; deviceNumber: string; deviceId: string; label: string }): Promise<string | null> {
  const key = holdKey(d.orgId, d.deviceNumber)
  const connId = serverHolds.get(key)?.connId ?? randomUUID()
  const claim = await claimPresence(
    { orgId: d.orgId, deviceNumber: d.deviceNumber, deviceId: d.deviceId },
    { kind: 'server', label: d.label },
    { connId, podAddr: podAddr() },
  )
  if (!claim.ok) return claim.holder.label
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

/** What became of each device {@link reopenServerHeld} found marked. */
export type ReopenOutcome = 'opened' | 'held-elsewhere' | 'not-tcp' | 'inactive' | 'gone' | 'refused' | 'failed'

/**
 * B51: open again each device the server held over TCP, as a person's Connect opens it, with that route's checks and one
 * more: the device is active (which the route does not refuse) and still TCP (else its mark is removed), no other holder
 * has it (`holdServerDevice`; one still held when `waitMs` ends is another's: left to it, its mark removed), and its
 * address is one the server may reach (`connectDevice` asks `resolveFiscalTcpTarget`).
 * A presence row an ended process left lapses within `DEAD_MS`, so the wait is that long at most.
 *
 * ⚠ The list is read once, and a device may be opened up to `waitMs` later: once held, each is READ AGAIN, and opened only
 * if it is still marked, active, over TCP and of an org whose home is here, with its address as it is now. One a person
 * deactivated, disconnected or moved off TCP, or whose org moved, meanwhile is `gone`: its hold let go, its mark left as
 * that write left it (B51 mend 1).
 *
 * ⚠ A device that does not open is NOT marked `error`, which would refuse every sale on it: its mark stays, the next
 * start tries again, and until then it waits for a person's Connect, as after any restart before B51. Never throws.
 */
export async function reopenServerHeld(o: { waitMs?: number; pollMs?: number } = {}): Promise<Array<{ deviceNumber: string; outcome: ReopenOutcome }>> {
  const waitMs = o.waitMs ?? DEAD_MS
  const deadline = Date.now() + waitMs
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
  let waiting: any[] = []
  for (const d of devices) {
    const orgId = String(d.orgId)
    try {
      if (d.connectionType !== 'tcp' || !d.isActive) {
        await forgetServerHeld(String(d._id), orgId)
        said(d, d.isActive ? 'not-tcp' : 'inactive')
        continue
      }
      waiting.push(d)
    } catch (e: any) {
      said(d, 'failed', { error: e?.message })
    }
  }
  for (;;) {
    const still: any[] = []
    for (const d of waiting) {
      const orgId = String(d.orgId)
      const deviceNumber = String(d.deviceNumber)
      try {
        const heldBy = await holdServerDevice({ orgId, deviceNumber, deviceId: String(d._id), label: d.name || 'the server' })
        if (heldBy) {
          if (Date.now() < deadline) still.push(d)
          else {
            await forgetServerHeld(String(d._id), orgId)
            said(d, 'held-elsewhere', { heldBy })
          }
          continue
        }
        // Read again, held: what the wait may have changed (a deactivation, a Disconnect, an edit off TCP, a move). The
        // org and the home scope under `$and`: the scope is an `orgId` condition, which a spread would put in its place.
        let now: any
        try {
          now = await FiscalDevice.findOne({
            _id: d._id, serverHeldAt: { $exists: true }, isActive: true, connectionType: 'tcp', $and: [{ orgId: d.orgId }, await homeScope()],
          }).lean().exec()
        } catch (e) {
          await releaseServerDevice(orgId, deviceNumber)
          throw e
        }
        if (!now) {
          await releaseServerDevice(orgId, deviceNumber)
          said(d, 'gone')
          continue
        }
        try {
          await connectDevice(String(now._id), now.manufacturer, buildConnectionConfig(now.connectionType, now.connectionParams || {}))
        } catch (e: any) {
          await releaseServerDevice(orgId, deviceNumber)
          said(d, e instanceof FiscalTargetError ? 'refused' : 'failed', { error: e?.message })
          continue
        }
        await getRepos().fiscalDevices.updateInOrg(String(d._id), orgId, { status: 'online', lastCommunicationAt: new Date() })
        said(d, 'opened')
      } catch (e: any) {
        said(d, 'failed', { error: e?.message })
      }
    }
    if (!still.length) return out
    waiting = still
    await new Promise(r => setTimeout(r, Math.max(0, Math.min(o.pollMs ?? 1_000, deadline - Date.now()))))
  }
}
