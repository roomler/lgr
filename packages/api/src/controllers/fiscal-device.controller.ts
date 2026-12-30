import { FiscalRoute, deviceFromParams } from 'fiscal/fiscal-route'
import { Elysia, t } from 'elysia'
import { AuthService } from '../auth/auth.service.js'
import { getRepos } from 'services/context'
import { FiscalDevice, POSSession, User } from 'db/models'
import { createAuditEntry } from 'services/biz/audit-log.service'
import {
  connectDevice,
  disconnectDevice,
  getDeviceStatusAnew,
  buildConnectionConfig,
  isDeviceConnected,
  lastFiscalized,
} from 'fiscal/fiscal-device.service'
import { noteDeviceState } from 'fiscal/device-reach'
import { fiscalCapabilities } from 'fiscal/capabilities'
import { can } from 'services/biz/access/evaluate'
import { onDevice, printDeviceReport, type DeviceReportRequest, type DeviceRow, type Status } from 'fiscal/device-command'
import { FiscalTargetError, fiscalTcpPolicy, resolveFiscalTcpTarget } from 'fiscal/tcp-target'
import { nodeRole } from 'config'
import { rebindBridgePrinter } from '../websocket/fiscal-bridge.js'
import { forgetServerHeld, holdServerDevice, releaseServerDevice } from '../websocket/fiscal-server-holds.js'

/**
 * B51 (row 94): what of an edit ends the server's hold of a device over TCP (`FiscalDevice.serverHeldAt`), so that no
 * start opens it again: a deactivation, a type that is no longer TCP, or another manufacturer while the server has it
 * open (the edit closes it). The device as it will be after the save.
 */
function editEndsServerHold(existing: any, body: { isActive?: boolean; connectionType?: string; manufacturer?: string }, closes: boolean): boolean {
  return body.isActive === false || (body.connectionType ?? existing.connectionType) !== 'tcp' || closes
}
/**
 * #1448: how long a person's Connect, Disconnect or deactivation waits for the device's turn, behind a document printing
 * on it: past it, 409 `device_busy`, nothing done.
 */
const OPEN_CLOSE_TURN_WAIT_MS = 30_000
let openCloseTurnWaitMs = OPEN_CLOSE_TURN_WAIT_MS

/** Tests only: a shorter wait for the turn, so the 409 `device_busy` path is proven in less than 30 s. Null puts it back. */
export function setOpenCloseTurnWait(ms: number | null): void {
  openCloseTurnWaitMs = ms ?? OPEN_CLOSE_TURN_WAIT_MS
}

/**
 * #1448: what opens or closes the server's connection to a device, and its writes, in the device's turn (`printsNothing`):
 * a person's Connect, Disconnect and deactivation, and the reopen of a device the server held over TCP
 * (`fiscal-server-holds.ts#reopenServerHeld`). None lands between another's open and its write, and none inside a
 * document printing on it. Null when the turn did not come in time: the caller answers 409.
 */
async function inOpenCloseTurn<T>(deviceId: string, run: () => Promise<T>): Promise<{ done: T } | null> {
  try {
    return { done: await deviceTurn(deviceId, run, { printsNothing: true, waitMs: openCloseTurnWaitMs }) }
  } catch (e) {
    if (e instanceof DeviceBusyError) return null
    throw e
  }
}
const BUSY = { message: 'A document is printing on this fiscal device. Nothing was changed: try again once it has finished.', code: 'device_busy' }
import { holderOf, livePresenceByDevice } from 'services/biz/fiscal-presence.service'
import { DeviceBusyError, deviceTurn } from 'fiscal/device-turn'
import { fiscalOperation } from 'fiscal/in-flight'
import type { ZReportResult } from 'fiscal/types'
import { settleAsOpener } from '../invoicing/lib/owed-z.js'
import { lgrsZOf, lgrsZOn } from '../invoicing/lib/close-not-recorded.js'

/** A report from the device page, audited on the device (POS Sessions audits on the session). */
function deviceReport(status: Status, orgId: string, userId: string, device: DeviceRow, report: DeviceReportRequest) {
  return printDeviceReport(status, device, report, {
    audit: (action, entityName) => createAuditEntry({ orgId, userId, action, module: 'fiscal', entityType: 'fiscal_device', entityId: device.id, entityName }),
  })
}

/**
 * A TCP device's address is checked when it is saved, so the admin hears about it at once — the
 * same check `connectDevice` makes again before it opens a socket, which is what actually protects
 * the server (it also covers any row saved without one). Returns an error body, or null.
 */
async function tcpTargetError(connectionType: string | undefined, params: { ip?: string } | undefined) {
  if (connectionType !== 'tcp') return null
  try {
    await resolveFiscalTcpTarget(params?.ip, fiscalTcpPolicy(nodeRole()))
    return null
  } catch (e) {
    if (e instanceof FiscalTargetError) return { message: e.message, code: e.code }
    throw e
  }
}

const ManufacturerSchema = t.Union([
  t.Literal('datecs'), t.Literal('daisy'), t.Literal('tremol'), t.Literal('eltrade'), t.Literal('incotex'),
])

/**
 * The model's `status` enum (`db/models/fiscal-device.model`). The device list and the till write what their bridge
 * saw; the PUT did not name it, so Elysia dropped it and answered 200 with nothing stored (FR-32.24 finding).
 * ⚠ `error` is not cosmetic: a device in `error` that no bridge holds makes the server 503 every sale on it
 * (`cash-register-till#getFiscalContext`), until a connect or a write of `online`/`offline` clears it.
 */
const DeviceStatusSchema = t.Union([t.Literal('online'), t.Literal('offline'), t.Literal('error')])

/**
 * A device's number is fixed once it is created. Other records keep it as TEXT, not as the device's id: a receipt's and
 * a sale's `fiscalDeviceNumber` (which a dead receipt and a refund find their device by, and the SUPTO export filters
 * and prints), a POS session's `deviceFloat.deviceNumber`, and the live presence rows, keyed by `(orgId, deviceNumber)`.
 * A new number would orphan every one of them, so the PUT refuses one (422) rather than drop it and answer 200, as it
 * did. The same number is accepted: the form sent it on every save.
 */
const DEVICE_NUMBER_IMMUTABLE = {
  code: 'device_number_immutable',
  message: 'A fiscal device\'s number cannot be changed after it is created. Add the other device as a new one.',
} as const

/** Strip connection params for non-admin users (M1: sensitive data exposure) */
function sanitizeDevice(device: any, runsDevices: boolean) {
  if (runsDevices) return device
  const { connectionParams, ...safe } = typeof device.toJSON === 'function' ? device.toJSON() : { ...device }
  return safe
}

/** A session a Z on this device would close the fiscal day under, as the page names it. */
interface SessionUnderZ { id: string; number: string; cashier: string }

/**
 * The sessions a Z on this device would close the fiscal day under: every one of its warehouse that is not closed. A
 * warehouse's sessions print on its devices. A close's own Z is not this route, and comes with its session's figures.
 * ⚠ #1349 (eleventh review): a session that carries LGR's Z on this device (an earlier close's, which printed and could
 * not be recorded) has its fiscal day closed already: it is listed apart (`closedByLgrsZ`, with that Z's number), to be
 * closed without a fiscal report, and never described as needing this Z. Listed with the others, a manager who
 * confirmed printed another Z over it. Whether the device's own day takes a Z is a separate question, and unchanged; the
 * page still asks before it (`closed_by_lgrs_z`, twelfth review), saying the Z closes the device's NEXT fiscal day.
 */
async function sessionsUnderZ(orgId: string, device: any): Promise<{ sessions: SessionUnderZ[]; closedByLgrsZ: Array<SessionUnderZ & { zReportNumber?: string }> }> {
  if (!device.warehouseId) return { sessions: [], closedByLgrsZ: [] }
  const open: any[] = await POSSession.find(
    { orgId, warehouseId: device.warehouseId, status: { $ne: 'closed' } },
    { sessionNumber: 1, cashierId: 1, zReportNumber: 1, zReport: 1, fiscalClosedAt: 1, fiscalDeviceId: 1 },
  ).sort({ openedAt: 1 }).lean().exec()
  const people: any[] = open.length ? await User.find({ _id: { $in: open.map(s => s.cashierId) } }, { firstName: 1, lastName: 1 }).lean().exec() : []
  const nameOf = (id: unknown) => {
    const person = people.find(p => String(p._id) === String(id))
    return person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : ''
  }
  const deviceId = String(device.id ?? device._id)
  // LGR's Z on this device: one the session says printed on another device closed that device's day, not this one's.
  const lgrsHere = (s: any) => lgrsZOn(s, deviceId)
  const named = (s: any): SessionUnderZ => ({ id: String(s._id), number: s.sessionNumber, cashier: nameOf(s.cashierId) })
  return {
    sessions: open.filter(s => !lgrsHere(s)).map(named),
    closedByLgrsZ: open.filter(lgrsHere).map(s => ({ ...named(s), ...lgrsZOf(s) })),
  }
}

/** #1751: how many of the warehouses a device stood in are kept. */
const STAYS_KEPT = 20

// ── Fiscal Devices ──

export const fiscalDeviceController = new Elysia({ prefix: '/org/:orgId/fiscal/device' })
  .use(AuthService)
  // FR-24.50: the routes that reach a fiscal device say which; one held on another pod runs there.
  .use(FiscalRoute)
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const filter: Record<string, any> = { orgId }
    if (query.warehouseId) filter.warehouseId = query.warehouseId
    if (query.isActive !== undefined) filter.isActive = query.isActive === 'true'

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10

    // `items` stays out of the response: spread next to the sanitized list, it handed every
    // caller the raw documents, connectionParams included, which sanitizeDevice exists to strip.
    const { items, ...pageInfo } = await r.fiscalDevices.findAll(filter, { page, size, sort: { name: 1 } })
    // FR-24.47: one read of the org's live presence rows, whichever pod holds each device.
    const live = await livePresenceByDevice(orgId)
    return {
      // `connected`: a bridge holds the device RIGHT NOW (the stored `status` is only the last
      // thing written). The POS terminal reads it to show "connected in another tab" rather
      // than offering a connect that can only fail: only one tab can hold a serial port.
      // `bridgedBy` is what the POS prints as "connected via Till 2" (FR-14.27). It is read from
      // the live presence rows (FR-24.47), on any pod, so it is absent once the bridge drops — unlike the stored
      // `connectionType`, which says what SHOULD hold the port, not what does.
      // `capabilities`: what the device's driver can do (`fiscal/capabilities`), from its
      // manufacturer and connection alone — known whether or not it is connected.
      fiscalDevices: items.map((d: any) => ({
        ...sanitizeDevice(d, can(user, 'devices.edit')),
        // Held by this process, or by a live row on any pod.
        connected: isDeviceConnected(d.id) || live.has(String(d.deviceNumber)),
        bridgedBy: holderOf(live.get(String(d.deviceNumber))) ?? undefined,
        // FR-23: what its status last said, for the terminal to show. A wrong reading must never be silent.
        fiscalized: lastFiscalized(d.id),
        capabilities: fiscalCapabilities(d.manufacturer, d.connectionType),
      })),
      ...pageInfo,
    }
  }, { isSignIn: true })
  .post('/', async ({ params: { orgId }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    if (body.deviceNumber.length !== 8) {
      return status(400, { message: 'Device number must be exactly 8 characters' })
    }

    // H6: a TCP device must name an address the server may connect to (see `tcpTargetError`).
    const targetError = await tcpTargetError(body.connectionType, body.connectionParams)
    if (targetError) return status(400, targetError)

    // A new device is active unless the form's Active switch was turned off before the first save.
    const device = await r.fiscalDevices.create({
      ...body,
      orgId,
      status: 'offline',
      isActive: body.isActive ?? true,
    } as any)

    createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'fiscal', entityType: 'fiscal_device', entityId: device.id, entityName: `${body.name} (${body.deviceNumber})` })

    return { fiscalDevice: device }
  }, {
    isSignIn: true,
    body: t.Object({
      deviceNumber: t.String({ minLength: 8, maxLength: 8 }),
      name: t.String(),
      manufacturer: ManufacturerSchema,
      connectionType: t.Union([t.Literal('serial'), t.Literal('tcp'), t.Literal('usb'), t.Literal('browser'), t.Literal('desktop')]),
      connectionParams: t.Optional(t.Object({
        port: t.Optional(t.String()),
        baudRate: t.Optional(t.Number()),
        ip: t.Optional(t.String()),
        tcpPort: t.Optional(t.Number()),
        usbPath: t.Optional(t.String()),
        // FR-14.27 — pins a desktop-bridged device to ONE desktop. Optional: unset, any desktop
        // the device is assigned to may bridge it.
        bridgeDesktopId: t.Optional(t.String()),
      })),
      // ⚠ Required, never null: the model requires a device's warehouse (its sales and its Z are the warehouse's).
      warehouseId: t.String(),
      workstationId: t.Optional(t.String()),
      // The model's field, and the form's Active switch: it was dropped here, so a device always started active.
      isActive: t.Optional(t.Boolean()),
    }),
  })
  .get('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as any
    if (!device) return status(404, { message: 'Fiscal device not found' })
    // The device page disables what the driver cannot do, and says why (`fiscal/capabilities`).
    return {
      fiscalDevice: {
        ...sanitizeDevice(device, can(user, 'devices.edit')),
        capabilities: fiscalCapabilities(device.manufacturer, device.connectionType),
      },
    }
  }, { isSignIn: true })
  .put('/:id', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const existing = await r.fiscalDevices.findOne({ id, orgId } as any) as any
    if (!existing) return status(404, { message: 'Fiscal device not found' })

    // The number is never written here: the same one is no change, another one is refused (DEVICE_NUMBER_IMMUTABLE).
    const { deviceNumber, ...changes } = body
    if (deviceNumber !== undefined && deviceNumber !== existing.deviceNumber) return status(422, DEVICE_NUMBER_IMMUTABLE)

    // The device as it will be after this save: `connectionParams` replaces the stored ones whole.
    const targetError = await tcpTargetError(
      body.connectionType ?? existing.connectionType,
      body.connectionParams ?? existing.connectionParams,
    )
    if (targetError) return status(400, targetError)

    const edit = async () => {
      // A live connection still runs the driver of the OLD manufacturer: the edit closes it, below.
      const closes = !!body.manufacturer && body.manufacturer !== existing.manufacturer && isDeviceConnected(id)
      // B51: a deactivation, a type off TCP or that close ends the server's hold: no start opens the device again.
      const endsHold = editEndsServerHold(existing, changes, closes)
      // #1751: since when it is out of use, and where it stood before: a receipt a person printed on it by hand is asked about after.
      const now = new Date()
      const left = {
        ...(body.isActive === false && existing.isActive !== false ? { deactivatedAt: now } : {}),
        ...(body.warehouseId && existing.warehouseId && body.warehouseId !== String(existing.warehouseId)
          ? { stoodIn: [...(existing.stoodIn ?? []), { warehouseId: existing.warehouseId, until: now }].slice(-STAYS_KEPT) } : {}),
      }
      const unset = [...(endsHold ? ['serverHeldAt'] : []), ...(body.isActive === true && existing.deactivatedAt ? ['deactivatedAt'] : [])]
      const saved = await r.fiscalDevices.updateInOrg(id, orgId, { ...changes, ...left } as any, {}, unset.length ? { unset } : {})

      // A live connection still runs the driver of the OLD manufacturer — replace it.
      if (closes) {
        // ⚠ `desktop` rebinds exactly like `browser`: both are bridges holding a port on the far
        // end of a socket, and the driver lives here either way. Only the transport differs, and
        // `rebindBridgePrinter` does not care which — it looks the socket up by (org, number).
        if (existing.connectionType === 'browser' || existing.connectionType === 'desktop') {
          // ⚠ `orgId` is part of the bridge's key now (two orgs may use the same device number).
          if (!rebindBridgePrinter(id, orgId, existing.deviceNumber, body.manufacturer!)) await disconnectDevice(id)
        } else {
          await disconnectDevice(id)
          // Closed: its presence row goes with it, as at a Disconnect.
          await releaseServerDevice(orgId, String(existing.deviceNumber))
        }
      }
      return saved
    }
    // #1448: an edit that may end the server's hold or close the device (a deactivation, a type off TCP, another
    // manufacturer) does it in the device's turn, as a Disconnect does.
    const mayEndHold = body.isActive === false || (body.connectionType !== undefined && body.connectionType !== 'tcp') ||
      (!!body.manufacturer && body.manufacturer !== existing.manufacturer)
    let updated: Awaited<ReturnType<typeof edit>>
    if (mayEndHold) {
      const turn = await inOpenCloseTurn(id, edit)
      if (!turn) return status(409, BUSY)
      updated = turn.done
    } else {
      updated = await edit()
    }

    createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'fiscal', entityType: 'fiscal_device', entityId: id, entityName: existing.name })

    return { fiscalDevice: updated }
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      // Named so that a different one is refused (422) rather than dropped with a 200; never stored by this route.
      deviceNumber: t.Optional(t.String()),
      name: t.Optional(t.String()),
      // The device form always sent it; without it here Elysia dropped it, so a device saved
      // under the wrong manufacturer could never be corrected.
      manufacturer: t.Optional(ManufacturerSchema),
      connectionType: t.Optional(t.Union([t.Literal('serial'), t.Literal('tcp'), t.Literal('usb'), t.Literal('browser'), t.Literal('desktop')])),
      connectionParams: t.Optional(t.Object({
        port: t.Optional(t.String()),
        baudRate: t.Optional(t.Number()),
        ip: t.Optional(t.String()),
        tcpPort: t.Optional(t.Number()),
        usbPath: t.Optional(t.String()),
        // FR-14.27 — pins a desktop-bridged device to ONE desktop. Optional: unset, any desktop
        // the device is assigned to may bridge it.
        bridgeDesktopId: t.Optional(t.String()),
      })),
      // Never null: the model requires a device's warehouse, so it can be moved but not cleared.
      warehouseId: t.Optional(t.String()),
      workstationId: t.Optional(t.String()),
      isActive: t.Optional(t.Boolean()),
      // What the device list and the till saw of the device (`DeviceStatusSchema`); audited as this update.
      status: t.Optional(DeviceStatusSchema),
    }),
  })
  .delete('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const existing = await r.fiscalDevices.findOne({ id, orgId } as any)
    if (!existing) return status(404, { message: 'Fiscal device not found' })

    // B51: deactivated, it is no longer the server's to open again at a start. #1448: in the device's turn, so no open
    // (the reopen's, a Connect's) lands between this write and the close.
    const turn = await inOpenCloseTurn(id, async () => {
      await r.fiscalDevices.updateInOrg(id, orgId, { isActive: false, deactivatedAt: new Date() } as any, {}, { unset: ['serverHeldAt'] })
      await disconnectDevice(id)
      await releaseServerDevice(orgId, String(existing.deviceNumber))
    })
    if (!turn) return status(409, BUSY)

    createAuditEntry({ orgId, userId: user.id, action: 'deactivate', module: 'fiscal', entityType: 'fiscal_device', entityId: id, entityName: existing.name })

    return { message: 'Fiscal device deactivated' }
  }, { isSignIn: true, fiscalDevice: deviceFromParams })
  // ── Device operations ──
  .post('/:id/connect', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as any
    if (!device) return status(404, { message: 'Fiscal device not found' })

    /**
     * ⚠ A bridged device is NOT opened by the server, and asking it to is refused **before** the
     * attempt — not left to fail in the catch below.
     *
     * The catch marks the device `status: 'error'`, and an `error` device makes the server 503
     * every sale once no bridge holds it (CLAUDE.md). So an admin idly pressing Connect on a
     * `desktop` or `browser` device would have taken the till out of service — a transport that
     * was never the server's to open, reported as a broken printer.
     */
    if (device.connectionType === 'desktop' || device.connectionType === 'browser') {
      return status(422, {
        message: device.connectionType === 'desktop'
          ? 'This device is opened by its LGR Desktop, not by the server. It connects by itself when the desktop is running.'
          : 'This device is opened from the CS Terminal in a browser, not by the server.',
      })
    }

    // FR-24.45: the device is the server's while it holds the presence row; not when another holds it.
    // B51 (row 94): a Connect that fails ends the server's hold, so no start opens the device again; one over TCP that
    // opens it marks it (`serverHeldAt`), so the API that serves after a stop opens it again by itself.
    // #1448: the hold, the open and the writes in the device's turn, as the reopen's and a Disconnect's.
    const endHold = { unset: ['serverHeldAt'] }
    const turn = await inOpenCloseTurn(id, async () => {
      const heldBy = await holdServerDevice({ orgId, deviceNumber: String(device.deviceNumber), deviceId: id, label: device.name || 'the server' })
      if (heldBy) {
        // #1448 mend 1: a holder of kind `server` is another process's API, the one before this one, which lets the device
        // go only at the end of its stop; this API's reopen waits for it (`reopenServerHeld`) and opens the device from
        // its mark. So the mark stays: removed, the reopen would find it `gone` and nothing would open the printer.
        if (heldBy.kind !== 'server') await forgetServerHeld(id, orgId)
        return status(409, { message: `This device is already connected by ${heldBy.label}.`, code: 'bridge_in_use' })
      }
      try {
        const config = buildConnectionConfig(device.connectionType, device.connectionParams || {})
        await connectDevice(id, device.manufacturer, config)
        await r.fiscalDevices.updateInOrg(id, orgId, { status: 'online', lastCommunicationAt: new Date(), ...(device.connectionType === 'tcp' ? { serverHeldAt: new Date() } : {}) } as any)
        return { message: 'Connected', status: 'online' }
      } catch (e: any) {
        // A refused address is the device's configuration, not a broken printer: nothing was
        // opened, and the device is NOT marked `error`, which would stop every sale on it.
        await releaseServerDevice(orgId, String(device.deviceNumber))
        if (e instanceof FiscalTargetError) {
          await forgetServerHeld(id, orgId)
          return status(422, { message: e.message, code: e.code })
        }
        await r.fiscalDevices.updateInOrg(id, orgId, { status: 'error' } as any, {}, endHold)
        return status(500, { message: `Connection failed: ${e.message}` })
      }
    })
    return turn ? turn.done : status(409, BUSY)
  }, { isSignIn: true, fiscalDevice: deviceFromParams })
  .post('/:id/disconnect', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any)
    if (!device) return status(404, { message: 'Fiscal device not found' })

    // #1448: in the device's turn, so the reopen's open and its `online` never land between this close and this write.
    const turn = await inOpenCloseTurn(id, async () => {
      await disconnectDevice(id)
      await releaseServerDevice(orgId, String(device.deviceNumber))
      // B51: let go by a person, it is no longer the server's to open again at a start.
      await r.fiscalDevices.updateInOrg(id, orgId, { status: 'offline' } as any, {}, { unset: ['serverHeldAt'] })
    })
    if (!turn) return status(409, BUSY)

    return { message: 'Disconnected', status: 'offline' }
  }, { isSignIn: true, fiscalDevice: deviceFromParams })
  .get('/:id/status', async ({ params: { orgId, id }, user, status: httpStatus }) => {
    if (!user) return httpStatus(401, { message: 'Unauthorized' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any)
    if (!device) return httpStatus(404, { message: 'Fiscal device not found' })

    const deviceStatus = await getDeviceStatusAnew(id)
    // #1481: what the read found is the device's reach, kept outside the request (no write of this read), home-guarded
    // by its org, and skipped quietly off the org's home: a mirror answers the read all the same.
    await noteDeviceState(orgId, id, deviceStatus.connected)

    return { deviceStatus }
  }, { isSignIn: true, fiscalDevice: deviceFromParams })
  /**
   * The device page's Z. ⚠ It closes the device's day whoever is selling on it: with a session open, that session's close
   * then read 0.00 from the device against what LGR counted. So it asks first, with 409 `sessions_open` naming them, and
   * goes through when asked again with `confirmed: true`. A session's close is not this route, and is not asked.
   * #1349 (twelfth review): with only sessions whose day LGR's Z closed, it asks too, as 409 `closed_by_lgrs_z`.
   */
  .post('/:id/z-report', async ({ params: { orgId, id }, user, status, body }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.z-report')) return status(403, { message: 'Admin or manager required for Z-reports' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    return onDevice(status, device, 'Z-Report', { feature: 'zReport' }, async (printer) => {
      // #1349 (eleventh review): the sessions whose day LGR's Z closed are named apart, never as sessions this Z closes.
      // ⚠ They still ask for a confirmation (twelfth review, reversing part of the eleventh's ruling), in words of their
      // own: their day is closed, and this Z closes the device's NEXT fiscal day (an empty one, or the sales rung after
      // LGR's Z). Printed unasked, a manager who meant to "close" such a session printed a Z of a day nobody looked at.
      const { sessions, closedByLgrsZ } = await sessionsUnderZ(orgId, device)
      const apart = closedByLgrsZ.length ? { closedByLgrsZ } : {}
      const next = closedByLgrsZ.map(s => `Session ${s.number} was closed by LGR's Z-report${s.zReportNumber ? ` No. ${s.zReportNumber}` : ''}`).join('; ')
      const nextDay = next ? ` ${next}; this Z-report closes the device's NEXT fiscal day (empty, or the sales rung after it), and each of them is closed without a fiscal report.` : ''
      const confirmed = (body as any)?.confirmed === true
      if (!confirmed && sessions.length) {
        return status(409, {
          code: 'sessions_open',
          sessions,
          ...apart,
          message: `Sessions ${sessions.map(s => s.number).join(', ')} are open on this device's warehouse. A Z-report closes the device's day under them, and their close then reads 0.00 from the device. Close them first, or send it again with confirmed.${nextDay}`,
        })
      }
      if (!confirmed && closedByLgrsZ.length) {
        return status(409, { code: 'closed_by_lgrs_z', sessions: [], closedByLgrsZ, message: `${nextDay.trim()} Send it again with confirmed to print it.` })
      }
      // FR-9.12 (#1349, third review): a device that owes a session's Z prints that one, once: the page's Z IS the owed Z,
      // and settles it. Its own after it printed a second, empty one. In one turn, so nothing prints between the look and
      // the Z, and the owed Z is no turn's opener here. Run as one (`settleAsOpener`, eighteenth review): what it throws but
      // the device's refusal is the server's (a 500 by its ref, the device untouched); this Z's own driver errors stay the device's.
      const done = await fiscalOperation(() => deviceTurn(id, async () => {
        const owed = await settleAsOpener(id, { userId: String(user.id), operatorCode: user.operatorCode })
        return owed ? { owed } : { result: await printer.printDailyZReport() }
      }, { noOpener: true }))
      if ('owed' in done && done.owed) {
        // The trail is the sessions' (`z_report`, or `z_report_found` for an attempt found to have printed).
        return { ...(done.owed.z ? { zReport: done.owed.z } : {}), owedZ: { sessions: done.owed.sessions, found: !done.owed.z }, ...apart }
      }
      const result = (done as { result: ZReportResult }).result

      createAuditEntry({ orgId, userId: user.id, action: 'z_report', module: 'fiscal', entityType: 'fiscal_device', entityId: id, entityName: `Z-Report #${result.reportNumber}` })

      return { zReport: result, ...apart }
    })
  }, { isSignIn: true, fiscalDevice: deviceFromParams, body: t.Optional(t.Object({ confirmed: t.Optional(t.Boolean()) })) })
  /**
   * A person sets a device's clock from the server's (FR-20.22): the confirmation the automatic sync
   * waits for. ⚠ When the server's clock is not verified, or the device's would move by more than
   * 2 minutes, it answers 409 with both times, and sets the clock only when asked again with
   * `confirm: true`. A device writes this time into fiscal records that cannot be corrected.
   */
  .post('/:id/sync-time', async ({ params: { orgId, id }, user, status, body }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.sync-time')) return status(403, { message: 'Admin or manager required for time sync' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    const { clockTrusted, formatStep, MAX_STEP_MS } = await import('fiscal/clock')
    return onDevice(status, device, 'Time sync', {}, async (printer) => {
      const theirs = await printer.readDateTime().catch(() => null)
      const now = new Date()
      const stepMs = theirs ? now.getTime() - theirs.getTime() : null
      const trust = clockTrusted()
      const doubt = !trust.ok
        ? trust.reason
        : stepMs === null
          ? 'the device\'s own clock could not be read'
          : Math.abs(stepMs) > MAX_STEP_MS
            ? `the device's clock would move by ${formatStep(stepMs)}`
            : null
      if (doubt && (body as any)?.confirm !== true) {
        return status(409, {
          code: 'clock_unconfirmed',
          message: `Check the time before setting it: ${doubt}.`,
          serverTime: now.toISOString(),
          deviceTime: theirs?.toISOString() ?? null,
        })
      }
      // #450: the time is the one this person was shown and confirmed (or there was nothing to doubt), so a clock that
      // is ahead goes back. The device's own refusal of a time before its last fiscal record still answers.
      await printer.syncDateTime(now, { stepBack: true })
      // #450: whatever the scheduled sync left for a person is settled.
      await FiscalDevice.updateOne({ _id: id, orgId }, { $unset: { clockHeld: 1 } }).exec()
      createAuditEntry({
        orgId, userId: user.id, action: 'update', module: 'fiscal', entityType: 'fiscal_device', entityId: id,
        entityName: device.name,
        changes: [{ field: 'clock', oldValue: theirs?.toISOString() ?? null, newValue: now.toISOString() }],
      })
      return { message: 'Time synchronized', serverTime: now.toISOString(), stepMs, verified: trust.ok }
    })
  }, { isSignIn: true, fiscalDevice: deviceFromParams, body: t.Optional(t.Object({ confirm: t.Optional(t.Boolean()) })) })
  // ── Report and operator endpoints ──
  .post('/:id/x-report', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    return deviceReport(status, orgId, user.id, device, { kind: 'x' })
  }, { isSignIn: true, fiscalDevice: deviceFromParams })
  .post('/:id/operator-report', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    return deviceReport(status, orgId, user.id, device, { kind: 'operator', operatorNumber: body.operatorNumber })
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      operatorNumber: t.Optional(t.Number()),
    }),
  })
  .post('/:id/fm-report', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    const { type, ...period } = body
    return deviceReport(status, orgId, user.id, device, { ...period, kind: type === 'by_date' ? 'fm_date' : 'fm_number' })
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      type: t.Union([t.Literal('by_date'), t.Literal('by_number')]),
      // The page sends null (or '') for a field left empty. Checked by hand (`printDeviceReport`),
      // so the answer says what is missing rather than failing the schema.
      startDate: t.Optional(t.Union([t.String(), t.Null()])),
      endDate: t.Optional(t.Union([t.String(), t.Null()])),
      startNumber: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
      endNumber: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
      detailed: t.Optional(t.Union([t.Boolean(), t.Null()])),
    }),
  })
  .post('/:id/ej-report', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    return deviceReport(status, orgId, user.id, device, { kind: 'ej', startDate: body.startDate, endDate: body.endDate })
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      startDate: t.Optional(t.Union([t.String(), t.Null()])),
      endDate: t.Optional(t.Union([t.String(), t.Null()])),
    }),
  })
  .post('/:id/program-operator', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    // Checked before anything reaches the device: an Eltrade's password AUTHENTICATES the change,
    // and three wrong ones lock it until it is switched off and on.
    const max = fiscalCapabilities(device.manufacturer, device.connectionType).maxOperators
    const n = body.operatorNumber
    return onDevice(status, device, 'Program operator', {
      feature: 'programOperator',
      check: () => Number.isInteger(n) && n >= 1 && n <= max ? null : `Operators on this device are numbered 1–${max}.`,
    }, async (printer) => {
      await printer.programOperator!(n, body.password, body.name)

      createAuditEntry({ orgId, userId: user.id, action: 'program_operator', module: 'fiscal', entityType: 'fiscal_device', entityId: id, entityName: `Program operator #${n} on ${device.name}` })

      return { message: 'Operator programmed' }
    })
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      operatorNumber: t.Number(),
      password: t.String(),
      name: t.String(),
    }),
  })
  .post('/:id/read-operator', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.report')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    // An Eltrade answers 400 here with its reason: its protocol has no command to read an operator.
    const max = fiscalCapabilities(device.manufacturer, device.connectionType).maxOperators
    const n = body.operatorNumber
    return onDevice(status, device, 'Read operator', {
      feature: 'readOperator',
      check: () => Number.isInteger(n) && n >= 1 && n <= max ? null : `Operators on this device are numbered 1–${max}.`,
    }, async (printer) => ({ operator: await printer.readOperator!(n) }))
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      operatorNumber: t.Number(),
    }),
  })
  // ── Payment types ──
  /**
   * The names the device prints for its payment slots (Eltrade 55h), for the device page's
   * "Payment types" card.
   */
  .get('/:id/payment-names', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    return onDevice(status, device, 'Reading payment types', { feature: 'paymentNames' }, async (printer) => ({
      paymentNames: await printer.readPaymentNames!(),
    }))
  }, { isSignIn: true, fiscalDevice: deviceFromParams })
  /**
   * Name one payment slot — on an Eltrade, the reserve slot 'R' that cash on delivery prints in, as
   * „НАЛОЖЕН ПЛАТЕЖ". ⚠ Admin only: the name prints on every receipt paid through the slot, so
   * renaming the card slot would print card payments under another name. Audited with the name it
   * replaced.
   */
  .post('/:id/payment-names', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.name-payments')) return status(403, { message: 'Admin required to name payment types' })
    const r = getRepos()

    const device = await r.fiscalDevices.findOne({ id, orgId } as any) as DeviceRow | null
    if (!device) return status(404, { message: 'Fiscal device not found' })

    return onDevice(status, device, 'Naming a payment type', {
      feature: 'paymentNames',
      check: () => !body.code.trim() ? 'Choose the payment type to name.' : !body.name.trim() ? 'Enter the name the device should print.' : null,
    }, async (printer) => {
      const named = await printer.programPaymentName!(body.code, body.name)

      createAuditEntry({
        orgId, userId: user.id, action: 'program_payment_name', module: 'fiscal', entityType: 'fiscal_device', entityId: id,
        entityName: `Payment type ${named.code} on ${device.name}`,
        changes: [{ field: `paymentName.${named.code}`, oldValue: named.previous ?? null, newValue: named.name }],
      })

      const { previous: _previous, ...paymentName } = named
      return { paymentName }
    })
  }, {
    isSignIn: true, fiscalDevice: deviceFromParams,
    body: t.Object({
      code: t.String({ maxLength: 4 }),
      name: t.String({ maxLength: 100 }),
    }),
  })

// ── Workstations ──

export const workstationController = new Elysia({ prefix: '/org/:orgId/fiscal/workstation' })
  .use(AuthService)
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const filter: Record<string, any> = { orgId }
    if (query.warehouseId) filter.warehouseId = query.warehouseId
    if (query.isActive !== undefined) filter.isActive = query.isActive === 'true'

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10

    const result = await r.workstations.findAll(filter, { page, size, sort: { code: 1 } })
    return { workstations: result.items, ...result }
  }, { isSignIn: true })
  .post('/', async ({ params: { orgId }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const workstation = await r.workstations.create({ ...body, orgId, isActive: true } as any)

    createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'fiscal', entityType: 'workstation', entityId: workstation.id, entityName: `${body.name} (${body.code})` })

    return { workstation }
  }, {
    isSignIn: true,
    body: t.Object({
      code: t.String(),
      name: t.String(),
      warehouseId: t.String(),
      fiscalDeviceId: t.Optional(t.String()),
    }),
  })
  .get('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const workstation = await r.workstations.findOne({ id, orgId } as any)
    if (!workstation) return status(404, { message: 'Workstation not found' })
    return { workstation }
  }, { isSignIn: true })
  .put('/:id', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const existing = await r.workstations.findOne({ id, orgId } as any)
    if (!existing) return status(404, { message: 'Workstation not found' })

    const updated = await r.workstations.updateInOrg(id, orgId, body as any)

    createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'fiscal', entityType: 'workstation', entityId: id, entityName: existing.name })

    return { workstation: updated }
  }, {
    isSignIn: true,
    body: t.Object({
      code: t.Optional(t.String()),
      name: t.Optional(t.String()),
      warehouseId: t.Optional(t.String()),
      fiscalDeviceId: t.Optional(t.String()),
      isActive: t.Optional(t.Boolean()),
    }),
  })
  .delete('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'devices.edit')) return status(403, { message: 'Admin or manager required' })
    const r = getRepos()

    const existing = await r.workstations.findOne({ id, orgId } as any)
    if (!existing) return status(404, { message: 'Workstation not found' })

    await r.workstations.updateInOrg(id, orgId, { isActive: false, deactivatedAt: new Date() } as any)

    createAuditEntry({ orgId, userId: user.id, action: 'deactivate', module: 'fiscal', entityType: 'workstation', entityId: id, entityName: existing.name })

    return { message: 'Workstation deactivated' }
  }, { isSignIn: true })
