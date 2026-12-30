/**
 * Fiscal Bridge Composable — Web Serial API + WebSocket relay.
 *
 * Opens a USB-connected fiscal printer via the Web Serial API (Chrome/Edge 89+)
 * and relays Datecs/Tremol/Eltrade protocol commands from the LGR server via WebSocket.
 *
 * State is stored at MODULE level (singleton) so the connection persists
 * across Vue router navigation. Only explicit disconnect() closes it.
 *
 * Usage:
 *   const bridge = useFiscalBridge()
 *   await bridge.requestPort()          // user gesture: select COM port
 *   await bridge.connect(orgId, devNum) // open WebSocket + register bridge
 *   // ... navigate between pages — connection stays alive
 *   await bridge.disconnect()           // explicit teardown
 */

import { ref } from 'vue'
import { IslResponseCollector } from './fiscalIslResponse'
import { DeviceNumbers, HeuristicCollector } from './fiscalWhoseAnswer'
import { SerialLine, SerialLineError } from './fiscalSerialLine'
import { getOrg } from '../session/session'
import { freshToken } from '../session/refresh'
import { registerSwitchGuard } from '../session/switch-guards'

import { fiscalBridgeStatus, type FiscalBridgeStatus } from './fiscalBridgeStatus'
export type { FiscalBridgeStatus }

/**
 * Why the last attempt failed, when the cause is known and fixable by the cashier.
 *
 * - `port_in_use`: the OS refused the open (Chrome's NetworkError "Failed to open serial port")
 *   because another tab, window or program holds the port. Windows gives a COM port to one opener
 *   at a time, and in Chrome that means one tab.
 * - `bridge_in_use`: the port opened here, but the SERVER already has a bridge for this device
 *   (FR-14.25). It used to evict the holder silently; it now refuses us instead, which is the
 *   right way round — the till that is printing keeps the device.
 * - `unauthenticated` / `forbidden`: the session is gone, or lacks `pos.write`.
 *
 * ⚠ None of these set status `'error'`. That status is what marks a device record `error`, after
 * which the server 503s every sale once no bridge holds it — so a situation the cashier can fix
 * must never reach it.
 */
export type FiscalBridgeErrorCode = '' | 'port_in_use' | 'bridge_in_use' | 'unauthenticated' | 'forbidden'

/** What the server read from the device right after the bridge registered (Eltrade). */
export interface FiscalBridgeDeviceInfo {
  deviceNumber: string
  /** false = the port opened but the device never answered (wrong port, or inside a sub-menu). */
  responding: boolean
  model?: string
  serialNumber?: string
  fiscalMemoryNumber?: string
  firmwareVersion?: string
  fiscalized?: boolean
  paperPresent?: boolean
  /** The device reports a serial number other than the configured device number. */
  serialMismatch?: boolean
  errors: string[]
  warnings: string[]
}

// ISL (Eltrade) read budget: the device answers within 60 ms and sends SYN every 60 ms
// while busy, so a silent line is detected fast instead of after the fixed 30 s.
const ISL_FIRST_BYTE_MS = 2500
const ISL_IDLE_MS = 8000
const ISL_DEFAULT_BUDGET_MS = 30000
/** Budgets above this (Z-report, fiscal-memory reports) are waited out without idle limits. */
const ISL_LONG_COMMAND_MS = 60000

// ─── Module-level singleton state (survives component unmount + navigation) ───
const status = fiscalBridgeStatus
// An org switch reloads the tab, dropping the printer mid-operation with nobody left bridging it
// (and a receipt possibly open on the device). The org menu refuses while this tab holds it.
registerSwitchGuard(() =>
  ['connecting', 'connected', 'reconnecting'].includes(status.value) ? 'orgSwitcher.blockedFiscal' : null,
)
const errorMessage = ref('')
const errorCode = ref<FiscalBridgeErrorCode>('')
const PORT_IN_USE_MESSAGE = 'The printer port is in use by another tab, window or program.'
const deviceNumber = ref('')
const manufacturer = ref('')
const deviceInfo = ref<FiscalBridgeDeviceInfo | null>(null)
const selectedBaudRate = ref(115200)
const baudRateOptions = [9600, 19200, 38400, 57600, 115200]
const isSupported = typeof navigator !== 'undefined' && 'serial' in navigator

/** One command on the wire at a time — two interleaved frames on one serial line are garbage. */
let relayQueue: Promise<void> = Promise.resolve()
/**
 * #1664: the commands of a Tremol, a Datecs or a Daisy this page gave up, whose answer may still come, and whether the numbers in the device's
 * answers count. The port itself is emptied: opened anew after a silence, and what comes between two commands answers nobody (`SerialLine`).
 */
const numbers = new DeviceNumbers()
/** FR-20.129: the commands handed to this page and not ended: on the wire, or waiting for it. */
let carrying = 0
/** FR-20.129: the hub said yes to this page's reload: no new command goes to the printer, and no link is made anew. */
let shut = false

let serialPort: any = null
/** What reads the port. ⚠ Nothing else takes a reader of it: the line keeps its own through a break (#1523). */
let line: SerialLine | null = null
let writer: WritableStreamDefaultWriter<Uint8Array> | null = null
let ws: WebSocket | null = null

// Remember last connection params for auto-reconnect
let lastOrgId = ''
let lastDeviceNumber = ''
let lastWarehouseId = ''
let portDisconnecting = false // flag to prevent ws.onclose from overriding error status
/** An admin took the device over: ws.onclose must keep that explanation, not overwrite it. */
let evicted = false

// ── FR-24.40/24.41/24.49: a bridge that comes back by itself ──────────────────────────────────

/**
 * This tab's id (FR-24.49), sent with the registration so a reconnect takes this tab's own
 * presence row over at once. sessionStorage: the same across a reload of the tab, another in
 * another tab. (A duplicated tab copies it, but cannot open the port the first tab holds.)
 */
function tabInstanceId(): string {
  try {
    let id = sessionStorage.getItem('lgr_bridge_instance')
    if (!id) {
      id = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
      sessionStorage.setItem('lgr_bridge_instance', id)
    }
    return id
  } catch {
    return ''
  }
}

/** The socket dropped with the port still open: reconnect, 1 s doubling to 30 s, no picker. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
let reconnectAttempt = 0
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
/** The cashier disconnected on purpose: nothing reconnects until they connect again. */
let stopped = false

function scheduleReconnect(immediately: boolean): void {
  if (reconnectTimer || stopped || evicted || !serialPort || !line || !writer || !lastDeviceNumber) return
  // FR-20.129: a bridge registered now would end the refusal the hub gave this page's reload. `openAgain` connects.
  if (shut) {
    status.value = 'reconnecting'
    return
  }
  const delay = immediately ? 0 : RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]
  reconnectAttempt++
  status.value = 'reconnecting'
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null
    if (stopped || evicted || !serialPort) return
    const ok = await connect(lastOrgId, lastDeviceNumber, lastWarehouseId, { reconnecting: true })
    if (ok) {
      reconnectAttempt = 0
      return
    }
    // Retried: the server is restarting, or another pod still holds our old row (bridge_in_use,
    // as the desktop retries it). Not retried: an eviction, a session that is gone, no permission.
    if (!evicted && errorCode.value !== 'unauthenticated' && errorCode.value !== 'forbidden') scheduleReconnect(false)
  }, delay)
}

function cancelReconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = null
  reconnectAttempt = 0
}

/**
 * #1649: a first connect (a press, a page load, the printer plugged back in) that the server refuses only because this page's own
 * connection from just before still stands (`own`) tries again by itself after these pauses, on the port that is open: no picker.
 * ⚠ One that another till or page refuses is told at once, and does not fight for the device.
 */
const OWN_STANDS_DELAYS_MS = [1_000, 2_000, 4_000]
let ownStands = false
/** Counted up by each connect and each disconnect: a pause that ends in another one's time goes no further. */
let connects = 0
/** Counted up as a port is let go or lost: what was under way on it is over. (One opened anew after a read timeout is the same port.) */
let portsLeft = 0
/** A page load gave up on that: nobody pressed anything, so nobody is told by the view (`useFiscalBridgeAlerts`). */
const notResumed = ref(false)
/**
 * FR-20.129: the last connect failed with no reason said (the server was not reached, or it did not answer), or with one of its
 * own words for "try again". A page load tries again on it, by itself, for as long as it lasts. ⚠ On no other refusal.
 */
let unanswered = false
const TRY_AGAIN_CODES = ['registration_failed', 'session_check_unavailable', 'role_check_unavailable', 'org_home_elsewhere']

/** What a page load needs to bring the bridge back without the picker (FR-24.41). */
interface RememberedBridge {
  orgId: string
  deviceNumber: string
  warehouseId: string
  baudRate: number
  usbVendorId?: number
  usbProductId?: number
  /** When: so that each connect, of any tab, leaves another entry (`openAfterLoad`). */
  at?: number
}
const REMEMBER_KEY = 'lgr_bridge_last'
/** FR-20.129: written as a page that had the port goes (`pagehide`), and read once by the page after it in this tab: the entry it had. */
const LEFT_KEY = 'lgr_bridge_left'
/** The remembered entry this page connected by, or opened its port for. */
let entry = ''
/** A page load waits for the port that the page before it in this tab has not let go yet. */
let waitsForPort = false
/** A page load's open of the port, on its way: whoever opens or closes a port waits for its end, since a port opens once. */
let opening: Promise<unknown> | null = null

function remember(): void {
  try {
    const info = serialPort?.getInfo?.() ?? {}
    const r: RememberedBridge = {
      orgId: lastOrgId, deviceNumber: lastDeviceNumber, warehouseId: lastWarehouseId, baudRate: selectedBaudRate.value, at: Date.now(),
      ...(info.usbVendorId !== undefined ? { usbVendorId: info.usbVendorId, usbProductId: info.usbProductId } : {}),
    }
    entry = JSON.stringify(r)
    localStorage.setItem(REMEMBER_KEY, entry)
  } catch { /* no storage: the cashier connects by hand, as before */ }
}

function forget(): void {
  try { localStorage.removeItem(REMEMBER_KEY) } catch { /* nothing to forget */ }
}

/** The port a page load would open by itself, and what it was connected as: null when none is remembered, or two could be meant. */
async function rememberedPort(currentOrgId: string): Promise<{ r: RememberedBridge; port: any } | null> {
  let r: RememberedBridge
  try {
    const raw = localStorage.getItem(REMEMBER_KEY)
    if (!raw) return null
    r = JSON.parse(raw)
  } catch {
    return null
  }
  if (!r?.deviceNumber || !currentOrgId || r.orgId !== currentOrgId) return null
  const ports: any[] = await (navigator as any).serial.getPorts().catch(() => [])
  const candidates = r.usbVendorId !== undefined
    ? ports.filter(p => { const i = p.getInfo?.() ?? {}; return i.usbVendorId === r.usbVendorId && i.usbProductId === r.usbProductId })
    : ports.length === 1 ? ports : []
  return candidates.length === 1 ? { r, port: candidates[0] } : null
}

function remembered(): string {
  try { return localStorage.getItem(REMEMBER_KEY) ?? '' } catch { return '' }
}

/** The page goes: the one after it in this tab is told which entry had the port. It reads whether another tab has connected since. */
function sayPortWasHere(): void {
  if (!entry || (!serialPort && !waitsForPort)) return
  try { sessionStorage.setItem(LEFT_KEY, entry) } catch { /* the next page tries the port once */ }
}

/** The entry of the page before this one in this tab, if that one had the port. Read once, so a tab duplicated later copies none. */
function portWasHere(): string {
  try {
    const left = sessionStorage.getItem(LEFT_KEY) ?? ''
    sessionStorage.removeItem(LEFT_KEY)
    return left
  } catch {
    return ''
  }
}

const pauseBefore = (attempt: number) => new Promise(r => setTimeout(r, RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]))

/** Open the port a page load found: `busy` where somebody has it. */
async function openFound(port: any, baudRate: number): Promise<'open' | 'busy' | 'failed'> {
  try {
    selectedBaudRate.value = baudRate || selectedBaudRate.value
    serialPort = port
    await openPort()
    serialPort.addEventListener('disconnect', handlePortDisconnect)
    errorCode.value = ''
    errorMessage.value = ''
    return 'open'
  } catch (e: any) {
    serialPort = null
    status.value = 'disconnected'
    if (e?.name !== 'NetworkError') return 'failed'
    errorCode.value = 'port_in_use'
    errorMessage.value = PORT_IN_USE_MESSAGE
    return 'busy'
  }
}

/**
 * The port after a page load, open, or null. Where the page before this one in this tab had it, the browser may not have let it go yet
 * (FR-20.129): tried again until it has. ⚠ In no other case, and no longer once another tab has connected: a tab that waited for a
 * port another one holds would take it at that one's next reload. Until it is open the status stays `disconnected`, so a person can press.
 */
async function openAfterLoad(currentOrgId: string): Promise<RememberedBridge | null> {
  const its = connects
  const left = portWasHere()
  try {
    for (let attempt = 0; ; attempt++) {
      const found = await rememberedPort(currentOrgId)
      if (its !== connects || serialPort) return null
      if (found) {
        entry = remembered()
        const open = openFound(found.port, found.r.baudRate)
        opening = open
        const how = await open
        opening = null
        // Whoever came meanwhile waited for this open, and has the port now or has closed it.
        if (its !== connects) return null
        if (how === 'open') return found.r
        if (how === 'failed') return null
      } else if (!attempt) return null
      if (!left || remembered() !== left) return null
      waitsForPort = true
      await pauseBefore(attempt)
      if (its !== connects || remembered() !== left) return null
    }
  } finally {
    waitsForPort = false
  }
}

/**
 * FR-24.41: after a page load, reopen the port this tab's org used, when it is unambiguous:
 * exactly one granted port matching the remembered USB vendor/product, or (a native COM port,
 * which reports neither) the only granted port. `getPorts()` needs no gesture for a port already
 * granted. A port another tab holds stays a message (`port_in_use`), never status `error`.
 * ⚠ Unproven on every till: Chrome's spec does not say outright that `open()` needs no gesture;
 * the USB reconnect path above already relies on it.
 *
 * FR-20.129: a server that is not reached or does not answer is tried again on the open port for as long as that lasts, as by a page that
 * stays: a load nobody asked for must not leave a till without its printer until a press. A refusal with a reason ends it (#1649).
 */
async function resume(currentOrgId: string): Promise<boolean> {
  if (!isSupported || serialPort || status.value !== 'disconnected') return false
  notResumed.value = false
  const r = await openAfterLoad(currentOrgId)
  if (!r) return false
  const port = portsLeft
  for (let attempt = 0; ; attempt++) {
    const its = connects + 1
    if (await connect(r.orgId, r.deviceNumber, r.warehouseId, { loaded: true })) return true
    // A disconnect, a press or an unplugged printer ended it: what they left is theirs.
    const mine = () => its === connects && port === portsLeft
    if (!mine()) return false
    if (!unanswered) {
      notResumed.value = ownStands
      return false
    }
    await pauseBefore(attempt)
    if (!mine()) return false
  }
}

/** Open `serialPort` and take both its ends. `again`: the same port, only for fresh streams. */
async function openPort(again = false): Promise<void> {
  await serialPort.open({ baudRate: selectedBaudRate.value, dataBits: 8, parity: 'none', stopBits: 1 })
  // DTR + RTS: an STM32 CDC ACM (Tremol M20) needs them.
  try { await serialPort.setSignals({ dataTerminalReady: true, requestToSend: true }) } catch { /* some ports don't support setSignals */ }
  line?.detach()
  line = new SerialLine(serialPort)
  if (!again) numbers.lineOpened()
  writer = serialPort.writable.getWriter()
}

/** Close `serialPort` with both its ends. */
async function letPortGo(): Promise<void> {
  portsLeft++
  try {
    serialPort.removeEventListener('disconnect', handlePortDisconnect)
    await line?.close()
    writer?.releaseLock()
    await serialPort.close()
  } catch { /* A port already closed throws here, and what asked for it goes on. */ }
  line = null
  writer = null
  serialPort = null
}

// Listen for device reconnect (USB plugged back in / powered on)
if (isSupported) {
  (navigator as any).serial.addEventListener('connect', async (event: any) => {
    // Only auto-reconnect if we were previously connected and lost it
    if (status.value !== 'error' || !lastDeviceNumber) return

    // Longer delay to let the USB device fully initialize after power-on
    await new Promise(r => setTimeout(r, 2000))

    status.value = 'reconnecting'
    errorMessage.value = 'Device detected — reconnecting...'
    try {
      // Chrome's connect event provides the port via event.port (SerialPort instance)
      let targetPort = event?.port
      if (!targetPort) {
        // Fallback: get from granted ports list
        const ports = await (navigator as any).serial.getPorts()
        targetPort = ports.length > 0 ? ports[0] : null
      }
      if (!targetPort) {
        status.value = 'disconnected'
        errorMessage.value = 'Device detected but port not available. Reconnect manually.'
        return
      }

      serialPort = targetPort
      await openPort()
      serialPort.addEventListener('disconnect', handlePortDisconnect)

      // Re-establish WebSocket bridge
      await connect(lastOrgId, lastDeviceNumber, lastWarehouseId)
    } catch (e: any) {
      // On failure, set to disconnected (not error) so user can manually reconnect
      // without the UI being stuck in error state
      status.value = 'disconnected'
      if (e?.name === 'NetworkError') {
        // Another tab reconnected first: it holds the port, and sales print through it.
        errorCode.value = 'port_in_use'
        errorMessage.value = PORT_IN_USE_MESSAGE
      } else {
        errorMessage.value = `Auto-reconnect failed: ${e.message}. Reconnect manually.`
      }
      // Clean up partial state
      if (serialPort) {
        if (line) { await line.close(); line = null }
        try { if (writer) { writer.releaseLock(); writer = null } } catch { /* already released: the close goes on */ }
        try { await serialPort.close() } catch { /* already closed: the close goes on */ }
        serialPort = null
      }
    }
  })
}

/**
 * Request a serial port from the browser's picker dialog.
 * Must be called from a user gesture (click handler).
 */
async function requestPort(): Promise<boolean> {
  if (!isSupported) {
    errorMessage.value = 'Web Serial API not supported in this browser. Use Chrome or Edge.'
    status.value = 'error'
    return false
  }

  errorCode.value = ''
  try {
    // No vendor filter. The list used to allow only a few USB-serial chips (STM32, FTDI,
    // CP210x, CH340, PL2303); a device on any other chip — an Eltrade A3, a Bluetooth SPP
    // link, a native COM port — was simply missing from the picker, with no hint why.
    const picked = await (navigator as any).serial.requestPort()
    // FR-20.129: a page load that still tries by itself ends here.
    connects++
    if (opening) await opening
    // The red chip asks for the port again while this tab still has it open, and a port opens once.
    if (serialPort && line) await letPortGo()
    serialPort = picked

    await openPort()

    // Listen for device disconnect (USB unplugged / powered off)
    serialPort.addEventListener('disconnect', handlePortDisconnect)

    return true
  } catch (e: any) {
    if (e.name === 'NotFoundError') return false // User cancelled picker
    if (e.name === 'NetworkError') {
      // The port is held elsewhere: usually another LGR tab that is connected right now,
      // printing every sale. The device is fine, so this is NOT 'error'. That status marks
      // the device record 'error', and the server then refuses sales once no tab holds it.
      serialPort = null
      errorCode.value = 'port_in_use'
      errorMessage.value = PORT_IN_USE_MESSAGE
      status.value = 'disconnected'
      return false
    }
    errorMessage.value = `Failed to open serial port: ${e.message}`
    status.value = 'error'
    return false
  }
}

/** `reconnecting`: the link of a page that stays dropped. `loaded`: a page load connects, and no server that answers is no error yet. */
interface ConnectAs { reconnecting?: boolean; loaded?: boolean }

/**
 * Connect to LGR's fiscal bridge WebSocket and start relaying commands.
 */
async function connect(orgId: string, devNumber: string, warehouseId?: string, opts: ConnectAs = {}): Promise<boolean> {
  const its = ++connects
  const port = serialPort
  for (const pause of opts.reconnecting ? [] : OWN_STANDS_DELAYS_MS) {
    if (await connectOnce(orgId, devNumber, warehouseId, { ...opts, again: true })) return true
    if (!ownStands) return false
    await new Promise(r => setTimeout(r, pause))
    if (its !== connects || serialPort !== port) return false
  }
  return connectOnce(orgId, devNumber, warehouseId, opts)
}

/** `again`: tried again by itself where its own connection stands, so that is not said yet. */
async function connectOnce(orgId: string, devNumber: string, warehouseId?: string, opts: ConnectAs & { again?: boolean } = {}): Promise<boolean> {
  ownStands = false
  unanswered = false
  if (!serialPort || !line || !writer) {
    errorMessage.value = 'Serial port not open. Call requestPort() first.'
    status.value = 'error'
    return false
  }

  deviceNumber.value = devNumber
  deviceInfo.value = null
  evicted = false
  stopped = false
  if (!opts.reconnecting) cancelReconnect()
  lastOrgId = orgId
  lastDeviceNumber = devNumber
  lastWarehouseId = warehouseId || ''
  const again = opts.reconnecting || (opts.loaded && status.value === 'reconnecting')
  status.value = again ? 'reconnecting' : 'connecting'

  const port = portsLeft
  let socket: WebSocket | null = null
  /** Its port was closed or picked anew meanwhile, or its link was closed: whatever comes of this attempt, the page's state is not its own. */
  const ended = () => port !== portsLeft || (!!socket && ws !== socket)
  try {
    // A live token (2026-12): a till left open overnight holds one that ran out, and the socket reads it only once.
    const token = await freshToken()
    // A disconnect while the token was being refreshed wins: no socket for a port it closed meanwhile.
    if (stopped || !serialPort || ended()) return false
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    ws = new WebSocket(`${protocol}//${location.host}/ws/fiscal-bridge`)
    socket = ws

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WebSocket connection timeout')), 10000)
      ws!.onopen = () => { clearTimeout(timeout); resolve() }
      ws!.onerror = () => { clearTimeout(timeout); reject(new Error('WebSocket connection failed')) }
    })

    // ⚠ A socket that opens after a newer one was made says nothing: `ws` is the newer one, and its commands would go nowhere.
    if (ended()) throw new Error('This connection was ended meanwhile.')
    // Register as fiscal bridge.
    //
    // ⚠ The token goes in the first MESSAGE, never in the socket URL (FR-14.25): a URL ends up in
    // proxy and ingress logs, which is S-05 all over again. The server takes the org from the
    // token, so `orgId` here is only cross-checked against it.
    ws.send(JSON.stringify({
      type: 'fiscal:bridge:register',
      deviceNumber: devNumber,
      orgId,
      warehouseId: warehouseId || '',
      token,
      // FR-24.49: a reconnect of this tab takes its own presence row over at once.
      instanceId: tabInstanceId(),
    }))

    // Wait for registration confirmation
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Bridge registration timeout')), 10000)
      ws!.onmessage = (event) => {
        const msg = JSON.parse(event.data)
        if (msg.type === 'fiscal:bridge:registered') {
          clearTimeout(timeout)
          manufacturer.value = msg.manufacturer || ''
          resolve()
        } else if (msg.type === 'fiscal:bridge:error') {
          clearTimeout(timeout)
          const err: any = new Error(msg.message)
          err.bridgeCode = msg.code
          ownStands = msg.own === true
          reject(err)
        }
      }
    })

    if (ended()) throw new Error('This connection was ended meanwhile.')
    const thisSocket = ws
    // Enter command relay loop
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.type === 'fiscal:command') {
        // FR-20.129: this page reloads: answered, never dropped, or the server waits out the command's whole timeout.
        if (shut) {
          thisSocket.send(JSON.stringify({ type: 'fiscal:response:error', commandId: msg.commandId, error: 'page_reloading' }))
          return
        }
        carrying++
        // Chained, not awaited in the handler: a handler per message runs concurrently, and
        // two commands must never share the serial line at once.
        relayQueue = relayQueue
          .then(() => relayCommand(msg.commandId, msg.frame, msg.protocol, msg.timeoutMs))
          .catch(() => { /* relayCommand reports its own failures; keep the queue alive */ })
          .finally(() => { carrying-- })
      } else if (msg.type === 'fiscal:bridge:info') {
        deviceInfo.value = {
          deviceNumber: msg.deviceNumber,
          responding: !!msg.responding,
          ...(msg.device || {}),
          errors: msg.device?.errors || [],
          warnings: msg.device?.warnings || [],
        }
      } else if (msg.type === 'fiscal:bridge:evicted') {
        // An admin deliberately took the device. Say who, and do NOT try to reconnect — racing
        // for the port with the tab that now owns it is how both ends end up with nothing.
        evicted = true
        cancelReconnect()
        forget()
        errorCode.value = 'bridge_in_use'
        errorMessage.value = msg.message || 'This fiscal device was taken over.'
        status.value = 'disconnected'
      }
    }

    ws.onclose = (event: CloseEvent) => {
      if (ws !== thisSocket) return // a newer socket replaced this one
      // Don't override 'error' status set by handlePortDisconnect, nor the eviction message —
      // the server closes the socket right after telling us who took the device, and a bare
      // "disconnected" would lose the only useful half of that.
      if (portDisconnecting || evicted) return
      // FR-24.40: the port is still open, so only the socket went (a deploy, a network blip): come
      // back by itself, no picker. 1012 is the server restarting (FR-24.44): at once.
      if (!stopped && serialPort && line && writer) {
        scheduleReconnect(event?.code === 1012)
        return
      }
      status.value = 'disconnected'
      deviceNumber.value = ''
    }

    ws.onerror = () => {
      // FR-24.40: a socket error is followed by its close, which reconnects; it is no device error.
      errorMessage.value = 'WebSocket connection lost'
    }

    status.value = 'connected'
    errorMessage.value = ''
    errorCode.value = ''
    reconnectAttempt = 0
    remember()
    return true
  } catch (e: any) {
    if (ended()) {
      try { socket?.close() } catch { /* already gone */ }
      return false
    }
    if (ownStands && opts.again) {
      try { ws?.close() } catch { /* already gone */ }
      return false
    }
    errorMessage.value = e.message
    // ⚠ A refusal the cashier can act on is NOT status 'error'. That status is what gets a device
    // record marked `error`, and once no bridge holds the device the server 503s every sale — so
    // "someone else has it" or "your session expired" must land on 'disconnected' with a code,
    // exactly as `port_in_use` already does.
    const code: FiscalBridgeErrorCode | undefined = e?.bridgeCode
    try { ws?.close() } catch { /* already gone */ }
    if (code === 'bridge_in_use' || code === 'unauthenticated' || code === 'forbidden') {
      errorCode.value = code
      // FR-24.40: a reconnect that met our own old row (bridge_in_use) keeps trying; scheduleReconnect decides.
      status.value = opts.reconnecting && code === 'bridge_in_use' ? 'reconnecting' : 'disconnected'
    } else {
      unanswered = !code || TRY_AGAIN_CODES.includes(code)
      // While reconnecting, an unreachable server is the restart we are waiting out, not a device error. After a page load too.
      status.value = opts.reconnecting || (opts.loaded && unanswered) ? 'reconnecting' : 'error'
    }
    return false
  }
}

/**
 * After a read timeout: line.cancel() has closed the readable stream, so reopen the port to
 * get fresh streams. Leaves the bridge in 'error' if the port will not come back.
 */
async function reopenSerialPort(): Promise<void> {
  try {
    if (line) await line.close()
    if (writer) { try { writer.releaseLock() } catch { /* already released: the reopen goes on */ } }
    await serialPort.close()
    await openPort(true)
  } catch {
    status.value = 'error'
    errorMessage.value = 'Serial port recovery failed after timeout'
  }
}

/** The line failed several times in a row, so the till says the printer is in error; the port is still open. */
let lineDown = false

/** The device answered: a line that was only failing is well again, and the till stops saying otherwise. */
function lineAnswered(): void {
  if (!lineDown) return
  lineDown = false
  if (status.value !== 'error') return
  status.value = 'connected'
  errorMessage.value = ''
}

/**
 * ISL (Eltrade) relay: write the frame, then read until the answer carrying its SEQ arrives.
 *
 * Differs from the heuristic relay in three ways that matter on a real line:
 *  - it stops on the answer to THIS command, dropping a late answer to an earlier one;
 *  - SYN bytes (busy, every 60 ms) extend the wait, so a long print is not cut off, while a
 *    device that never answers is given up on after ISL_FIRST_BYTE_MS, not 30 s;
 *  - a bare NAK is returned at once so the server can resend.
 */
async function relayIslCommand(commandId: string, frameBase64: string, timeoutMs?: number) {
  if (!ws) return
  if (!line || !writer) {
    // Answer instead of dropping the command — otherwise the server waits out its full timeout.
    ws.send(JSON.stringify({ type: 'fiscal:response:error', commandId, error: 'Serial port not open — device disconnected' }))
    return
  }
  const budget = timeoutMs && timeoutMs > 0 ? timeoutMs : ISL_DEFAULT_BUDGET_MS
  const long = budget > ISL_LONG_COMMAND_MS
  const deadline = Date.now() + budget
  const reading = line
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    const frame = Uint8Array.from(atob(frameBase64), c => c.charCodeAt(0))
    const collector = new IslResponseCollector(frame[2])
    reading.begin()
    await writer.write(frame)

    let timedOut = false
    const arm = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        reading.cancel().catch((e: unknown) => console.warn('[fiscal bridge] cancel after a timeout failed', e))
      }, Math.max(1, Math.min(ms, deadline - Date.now())))
    }
    arm(long ? budget : ISL_FIRST_BYTE_MS)

    let state: 'more' | 'frame' | 'nak' = 'more'
    while (true) {
      const { value, done } = await reading.read()
      if (done || timedOut) break
      if (value && value.length) {
        state = collector.push(value)
        if (state !== 'more') break
        arm(long ? budget : ISL_IDLE_MS)
      }
    }
    clearTimeout(timer)

    if (!timedOut && state === 'more') {
      // The stream ended under us (port closed / device unplugged) before a full answer.
      if (ws) ws.send(JSON.stringify({ type: 'fiscal:response:error', commandId, error: 'Serial port closed while reading the answer — device disconnected' }))
      return
    }

    if (timedOut) {
      const heard = collector.received > 0
      await reopenSerialPort()
      if (ws) {
        ws.send(JSON.stringify({
          type: 'fiscal:response:error',
          commandId,
          error: heard
            ? 'Serial read timeout — the device stopped answering mid-response'
            : 'Serial read timeout — no answer from the device',
        }))
      }
      return
    }

    ws.send(JSON.stringify({
      type: 'fiscal:response',
      commandId,
      frame: btoa(String.fromCharCode(...collector.bytes())),
    }))
    lineAnswered()
  } catch (e: any) {
    if (ws) {
      ws.send(JSON.stringify({ type: 'fiscal:response:error', commandId, error: e.message }))
    }
    // #1523: the line is open again, so the printer is held as before. One that only fails is said, as a dead one is.
    if (e instanceof SerialLineError && !reading.failing) return
    lineDown = e instanceof SerialLineError
    status.value = 'error'
    errorMessage.value = `Serial error: ${e.message}`
  } finally {
    clearTimeout(timer) // ⚠ Left running, it would cancel the read of a later command.
    reading.end()
  }
}

/**
 * Relay a single fiscal command: decode base64 frame → write to serial → read response → send back.
 * `protocol: 'isl'` (Eltrade) switches to the frame-aware reader; without it the original
 * Datecs/Tremol heuristic below runs unchanged.
 */
async function relayCommand(commandId: string, frameBase64: string, protocol?: string, timeoutMs?: number) {
  if (protocol === 'isl') return relayIslCommand(commandId, frameBase64, timeoutMs)
  if (!line || !writer || !ws) return
  const reading = line
  let readTimeout: ReturnType<typeof setTimeout> | undefined
  let collector: HeuristicCollector | undefined
  let whole = false
  const dropped = () => (collector?.dropped().length ? { dropped: collector.dropped() } : {})

  try {
    const frame = Uint8Array.from(atob(frameBase64), c => c.charCodeAt(0))
    collector = new HeuristicCollector(frame, numbers)
    reading.begin()
    await writer.write(frame)

    let timedOut = false
    readTimeout = setTimeout(() => {
      timedOut = true
      reading.cancel().catch((e: unknown) => console.warn('[fiscal bridge] cancel after a timeout failed', e))
    }, 30000)

    while (true) {
      const { value, done } = await reading.read()
      if (done || timedOut) break
      // An earlier command's answer is dropped there, and the wait goes on inside the same 30 s (#1664).
      if (value?.length && (whole = collector.push(value))) break
    }

    clearTimeout(readTimeout)

    if (timedOut) {
      await reopenSerialPort()
      if (ws) {
        ws.send(JSON.stringify({
          type: 'fiscal:response:error',
          commandId,
          error: 'Serial read timeout (30s)',
          ...dropped(),
        }))
      }
      return
    }

    if (!whole) {
      // The stream ended under us. ⚠ Never handed over as an answer: a Tremol's driver reads an empty one as accepted.
      ws.send(JSON.stringify({ type: 'fiscal:response:error', commandId, error: 'Serial port closed while reading the answer — device disconnected', ...dropped() }))
      return
    }

    ws.send(JSON.stringify({
      type: 'fiscal:response',
      commandId,
      frame: btoa(String.fromCharCode(...collector.bytes())),
      ...dropped(),
    }))
    lineAnswered()
  } catch (e: any) {
    if (ws) {
      ws.send(JSON.stringify({
        type: 'fiscal:response:error',
        commandId,
        error: e.message,
        ...dropped(),
      }))
    }
    // #1523: the line is open again, so the printer is held as before. One that only fails is said, as a dead one is.
    if (e instanceof SerialLineError && !reading.failing) return
    lineDown = e instanceof SerialLineError
    status.value = 'error'
    errorMessage.value = `Serial error: ${e.message}`
  } finally {
    clearTimeout(readTimeout) // ⚠ Left running, it would cancel the read of a later command.
    if (!whole) collector?.gaveUp()
    reading.end()
  }
}

/**
 * Handle unexpected serial port disconnect (USB unplugged / device powered off).
 * Cleans up state and notifies the user via reactive status.
 */
function handlePortDisconnect() {
  portsLeft++
  cancelReconnect()
  line?.detach()
  line = null
  writer = null
  serialPort = null
  portDisconnecting = true
  status.value = 'error'
  errorMessage.value = 'Fiscal device disconnected (USB unplugged or powered off)'
  try { if (ws) { ws.close(); ws = null } } catch { /* a socket already closed throws, and the disconnect goes on */ }
  // Reset flag after a tick so future ws.onclose works normally
  setTimeout(() => { portDisconnecting = false }, 100)
}

/**
 * Disconnect serial port and WebSocket. Only call explicitly — NOT on unmount.
 */
async function disconnect() {
  // On purpose: nothing reconnects, and the next page load does not bring it back.
  stopped = true
  connects++
  cancelReconnect()
  forget()
  if (opening) await opening
  if (serialPort) await letPortGo()
  try {
    if (ws) { ws.close(); ws = null }
  } catch { /* Teardown: a socket already closed throws here, and the teardown goes on. */ }
  status.value = 'disconnected'
  deviceNumber.value = ''
  manufacturer.value = ''
  deviceInfo.value = null
  errorMessage.value = ''
  errorCode.value = ''
}

/** FR-20.129: a page that did not reload carries commands again; a link that dropped meanwhile comes back at once. */
function openAgain(): void {
  shut = false
  if (status.value === 'reconnecting') scheduleReconnect(true)
}

/**
 * FR-20.129: what the sale page asks of its bridge before it reloads to take the build served
 * (`web/src/modules/invoicing/pos/take-build.ts`).
 */
export const bridgeForReload = {
  /**
   * `none`: this page holds no port. `held`: it holds one, its bridge is up, and a page load opens that port again by
   * itself. `unsure`: anything else (connecting, away, in error, waiting for the port after a load, a port only the picker would open
   * again): no reload.
   */
  async holds(): Promise<'none' | 'held' | 'unsure'> {
    if (waitsForPort) return 'unsure'
    if (status.value === 'disconnected' && !serialPort) return 'none'
    if (status.value !== 'connected' || !serialPort) return 'unsure'
    const known = await rememberedPort(lastOrgId)
    return known?.r.deviceNumber === lastDeviceNumber ? 'held' : 'unsure'
  },
  /** The link the bridge runs on now, or null: another one is another registration, which ends the hub's yes. */
  link: (): unknown => (status.value === 'connected' ? ws : null),
  carrying: (): boolean => carrying > 0,
  deviceNumber: (): string => lastDeviceNumber,
  /** This tab, as its bridge registered. */
  page: tabInstanceId,
  shut: (): void => { shut = true },
  openAgain,
}

/**
 * Composable — returns the shared singleton state + methods.
 * No onUnmounted hook — connection persists across navigation.
 */
export function useFiscalBridge() {
  return {
    status,
    errorMessage,
    errorCode,
    deviceNumber,
    manufacturer,
    deviceInfo,
    notResumed,
    selectedBaudRate,
    baudRateOptions,
    isSupported,
    requestPort,
    connect,
    disconnect,
    resume,
  }
}

// FR-24.41: after a page load, the bridge this tab's org last used comes back by itself when its
// port is unambiguous. Shortly after the page settles; what `resume` gives up on leaves the usual Connect.
if (isSupported && typeof window !== 'undefined') {
  window.addEventListener('pagehide', sayPortWasHere)
  setTimeout(() => {
    const orgId = getOrg()?.id
    if (orgId) void resume(orgId).catch(() => undefined)
  }, 500)
}
