import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mongoose } from 'db/connection'
import { Desktop, FiscalPresence } from 'db/models'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestFiscalDevice, createTestOrg, createTestWarehouse } from '../helpers/factories'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { claimPresence, releasePresence, watchDevice } from 'services/biz/fiscal-presence.service'
import { getPrinter, isDeviceConnected, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { logger } from 'services/logger'
import { handleClose, handleMessage, handleOpen, presenceTick } from '../../../api/src/websocket/fiscal-bridge.js'

/**
 * #1641: the connections of a till, their ends and the hub's tick, in EVERY order their questions to the database can be done and
 * answered in: the real registration over a presence row held in memory, each command in two steps (done, answered), and the next
 * step picked by the walk. All orders of the short scenarios, and a sample that is the same on every run of the long ones.
 *
 * At the end the row, the line in memory, the printer and the open socket name ONE connection, or none. A till is never told
 * `evicted` for a connection of its own, and the print begun on its latest connection is not cut.
 */

const SAMPLE = 2_000
const ALL_UP_TO = 4_000

const by = new AsyncLocalStorage<string>()
const turn = () => new Promise<void>(r => setImmediate(r))

// ── the presence row, and who waits for which of its answers ──
let row: any = null
let ids = 0
let gated = false
let waiting: Array<{ who: string; go: () => void }> = []
const step = () => gated ? new Promise<void>(go => { waiting.push({ who: by.getStore() ?? '?', go }) }) : Promise.resolve()
const hit = (filter: any) => !!row && Object.entries(filter).every(([k, v]: any) =>
  k === '$expr' || (v?.$exists === false ? !(k in row) : String(v instanceof Date ? +v : v) === String(row[k] instanceof Date ? +row[k] : row[k])))
const command = (run: (...a: any[]) => unknown) => (...a: any[]) => {
  const exec = async () => {
    await step()
    let said: unknown, failed: unknown
    try { said = run(...a) } catch (e) { failed = e }
    await step()
    if (failed) throw failed
    return said
  }
  const q: any = { exec, lean: () => q, maxTimeMS: () => q, then: (y: any, z: any) => exec().then(y, z) }
  return q
}
const theRow = {
  updateOne: command((filter, change, opts) => {
    if (opts?.upsert) {
      if (row) throw Object.assign(new Error('E11000'), { code: 11000 })
      row = { _id: ++ids, ...change.$set }
      return { matchedCount: 0 }
    }
    if (!hit(filter)) return { matchedCount: 0 }
    row = { ...row, ...change.$set }
    for (const f of Object.keys(change.$unset ?? {})) delete row[f]
    return { matchedCount: 1 }
  }),
  findOne: command(filter => hit(filter) ? { ...row } : null),
  exists: command(filter => hit(filter) ? { _id: row._id } : null),
  deleteOne: command(filter => { const was = hit(filter); if (was) row = null; return { deletedCount: Number(was) } }),
  findOneAndUpdate: command(filter => hit(filter) ? { ...row } : null),
}

let takenOff = false
let w: { orgId: string; deviceId: string; A: string; B: string }
const key = () => ({ orgId: w.orgId, deviceNumber: 'ED1' })
const real = { exec: mongoose.Query.prototype.exec, log: { ...logger } as any }
const LEVELS = ['info', 'warn', 'error'] as const

beforeAll(async () => {
  await setupTestDB()
  const org = await createTestOrg()
  const orgId = String(org._id)
  const device = await createTestFiscalDevice(org._id, (await createTestWarehouse(org._id))._id, { deviceNumber: 'ED1', manufacturer: 'datecs', connectionType: 'desktop', status: 'online' } as any)
  const till = async (name: string) => {
    const d = await Desktop.create({ orgId: org._id, name, installationId: name, machineId: name, publicKey: 'x'.repeat(60), status: 'active', appVersion: '0.2.0', fiscalDeviceIds: [device._id], lastSeenAt: new Date() } as any)
    return signDesktopToken({ desktopId: String(d._id), orgId, keyEpoch: 1 }).token
  }
  w = { orgId, deviceId: String(device._id), A: await till('A'), B: await till('B') }
  // The row's real index first: the service waits for it once in a process, and other test files need it.
  await claimPresence({ ...key(), deviceId: w.deviceId }, { kind: 'user', label: 'x' }, { connId: 'x' })
  await releasePresence(key(), 'x')
  Object.assign(FiscalPresence, theRow)
  ;(Desktop as any).exists = command(() => takenOff ? { _id: 1 } : null)
  // Everything else the registration asks is answered at once, from its first answer.
  const answers = new Map<string, unknown>()
  ;(mongoose.Query.prototype as any).exec = async function (this: any, ...a: any[]) {
    const its = `${this.model.modelName}|${this.op}|${JSON.stringify(this.getFilter())}`
    if (!answers.has(its)) answers.set(its, await (real.exec as any).apply(this, a))
    return answers.get(its)
  }
  for (const l of LEVELS) (logger as any)[l] = () => {}
}, 120_000)
afterAll(async () => {
  mongoose.Query.prototype.exec = real.exec
  for (const f of Object.keys(theRow)) delete (FiscalPresence as any)[f]
  delete (Desktop as any).exists
  for (const l of LEVELS) (logger as any)[l] = real.log[l]
  await teardownTestDB()
}, 60_000)

type Socket = { name: string; open: boolean; said: string[]; commands: number; why?: string } & Record<string, any>
type Sockets = Record<string, Socket>
type Act = { who: string; run: (s: Sockets) => Promise<unknown> }

function socket(name: string): Socket {
  const ws: Socket = {
    name, raw: { name }, open: true, said: [], commands: 0,
    send: (text: string) => {
      const msg = JSON.parse(text)
      // Nobody is at the other end of a till's connection once it opened its next one: here that is known at once (#1649).
      if (msg.type === 'fiscal:command' && !msg.frame) throw new Error('the socket is gone')
      if (msg.type === 'fiscal:command') ws.commands++
      else if (ws.open) ws.said.push(msg.code ?? msg.type.split(':')[2])
    },
    close: (_code?: number, why?: string) => {
      if (!ws.open) return
      Object.assign(ws, { open: false, why })
      void handleClose(ws)
    },
  }
  return ws
}

/** A till's connection registers. `c0`, `c1`, … are opened in that order, whichever registers first. */
const reg = (name: string, till: 'A' | 'B' = 'A', who = name): Act =>
  ({ who, run: s => handleMessage(s[name], { type: 'fiscal:bridge:register', deviceNumber: 'ED1', token: w[till] }) })
const ends = (name: string): Act => ({ who: `x${name}`, run: async s => { s[name].close(1000, 'client'); await handleClose(s[name]) } })
const tick: Act = { who: 'tick', run: () => presenceTick() }
const rowGoes: Act = { who: 'ttl', run: async () => { row = null } }
const isTakenOff: Act = { who: 'off', run: async () => { takenOff = true } }

/** Which socket a command of the routed printer goes out on. */
async function prints(sockets: Sockets): Promise<string | null> {
  const printer: any = isDeviceConnected(w.deviceId) ? getPrinter(w.deviceId) : null
  if (!printer) return null
  for (const s of Object.values(sockets)) s.commands = 0
  void printer.sendCommand(Buffer.from([1])).catch(() => {})
  await turn()
  return Object.values(sockets).filter(s => s.commands).map(s => s.name).join('+') || 'a closed one'
}

/** One order of a scenario, and what is wrong at its end. `pick(n)`: which of the n that wait goes on. */
async function one(names: string[], first: Act[], acts: Act[], latest: string, cut: boolean, pick: (n: number) => number): Promise<{ wrong: string[]; latest: string }> {
  row = null
  waiting = []
  gated = takenOff = false
  const sockets: Sockets = Object.fromEntries(names.map(n => [n, socket(n)]))
  for (const s of Object.values(sockets)) handleOpen(s)
  for (const a of first) await by.run(a.who, () => a.run(sockets))
  const live = sockets[latest]
  let print: ReturnType<typeof watchDevice> | null = null
  gated = true
  let running = acts.length
  const threw: string[] = []
  for (const a of acts) void by.run(a.who, async () => {
    await step()
    try { await a.run(sockets) } catch (e) { threw.push(`${a.who} threw ${(e as Error).message}`) } finally { running-- }
  })
  for (;;) {
    for (let still = 0, n = -1; still < 3; still++) { await turn(); if (waiting.length !== n) { n = waiting.length; still = 0 } }
    if (!print && live.open && live.said.at(-1) === 'registered') print = watchDevice(key())
    if (!waiting.length) { if (!running) break; continue }
    waiting.sort((a, b) => a.who < b.who ? -1 : a.who > b.who ? 1 : 0)
    waiting.splice(waiting.length > 1 ? pick(waiting.length) : 0, 1)[0].go()
  }
  gated = false
  // Both clients close a socket that was refused.
  for (const s of Object.values(sockets)) if (s.open && /bridge_in_use|registration_failed|device_taken_off/.test(s.said.at(-1) ?? '')) { s.close(1000, `refused: ${s.said.at(-1)}`); await handleClose(s) }
  await presenceTick()
  for (let i = 0; i < 6; i++) await turn()

  const routed = await prints(sockets)
  const open = Object.values(sockets).filter(s => s.open && s.said.at(-1) === 'registered').map(s => s.name).join('+') || null
  const stands = await watchDevice(key()).alone()
  const wrong = [...threw]
  if (routed !== open) wrong.push(`open ${open}, prints on ${routed}`)
  if (!!row !== !!routed || stands !== !!routed) wrong.push(`prints on ${routed}, row ${!!row}, its own ${stands}`)
  for (const s of Object.values(sockets)) if (s.said.includes('evicted')) wrong.push(`${s.name} evicted`)
  if (Object.values(sockets).some(s => s.why?.includes('registration_failed'))) wrong.push('registration_failed')
  if (cut && print && live.open && !await print.alone()) wrong.push('a print of the latest was cut')
  const its = routed === latest ? 'prints' : live.why ?? 'open, with no printer'

  for (const s of Object.values(sockets)) { s.open = false; await handleClose(s) }
  row = null
  unregisterPrinter(w.deviceId)
  return { wrong, latest: its }
}

/** Every order (`all`), or a sample of them: how the latest connection ended, and what went wrong in how many. */
async function walk(all: boolean, names: string[], first: Act[], acts: Act[], cut = true) {
  const ended = new Set<string>()
  const wrong: Record<string, number> = {}
  let orders = 0
  const go = async (pick: (n: number) => number) => {
    const r = await one(names, first, acts, names.at(-1)!, cut, pick)
    orders++
    ended.add(r.latest)
    for (const x of r.wrong) wrong[x] = (wrong[x] ?? 0) + 1
  }
  if (!all) {
    let seed = 12345
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000 }
    while (orders < SAMPLE) await go(n => Math.floor(next() * n))
  } else for (const path: number[] = [0]; path.length;) {
    const width: number[] = []
    await go(n => { const at = width.push(n) - 1; return path[at] ??= 0 })
    if (orders > ALL_UP_TO) throw new Error(`more than ${ALL_UP_TO} orders: take a sample`)
    path.length = width.length
    while (path.length && path.at(-1)! + 1 >= width[path.length - 1]) path.pop()
    if (path.length) path[path.length - 1]++
  }
  return { ended: [...ended].sort(), wrong }
}

describe('every order of a till\'s connections ends with one open connection that prints, or none (#1641)', () => {
  const [c0, c1, c2, c3] = ['c0', 'c1', 'c2', 'c3'].map(n => reg(n))
  const PRINTS = ['prints']

  for (const [what, all, names, first, acts] of [
    ['two connections', true, ['c1', 'c2'], [], [c1, c2]],
    ['the routed one ends while the next signs in', true, ['c0', 'c1'], [c0], [c1, ends('c0')]],
    ['the next signs in under the tick', true, ['c0', 'c1'], [c0], [c1, tick]],
    ['one socket registers twice', true, ['c1'], [], [c1, reg('c1', 'A', 'c1 again')]],
    ['two more while one is routed', false, ['c0', 'c1', 'c2'], [c0], [c1, c2]],
    ['two, and the old one ends', false, ['c1', 'c2'], [], [c1, c2, ends('c1')]],
    ['the routed one ends, under the tick', false, ['c0', 'c1'], [c0], [c1, ends('c0'), tick]],
    ['two, under the tick', false, ['c1', 'c2'], [], [c1, c2, tick]],
    ['two, the old one ends, under the tick', false, ['c1', 'c2'], [], [c1, c2, ends('c1'), tick]],
    ['three', false, ['c1', 'c2', 'c3'], [], [c1, c2, c3]],
    ['three while one is routed, under the tick', false, ['c0', 'c1', 'c2', 'c3'], [c0], [c1, c2, c3, tick]],
  ] as Array<[string, boolean, string[], Act[], Act[]]>) it(`${what}: the latest prints, and its print is not cut`, async () => {
    expect(await walk(all, names, first, acts)).toEqual({ ended: PRINTS, wrong: {} })
  }, 60_000)

  it('the row goes while the till connects again, under the tick: the latest prints', async () => {
    expect(await walk(false, ['c0', 'c1'], [c0], [rowGoes, c1, tick], false)).toEqual({ ended: PRINTS, wrong: {} })
    expect(await walk(false, ['c0', 'c1', 'c2'], [c0], [rowGoes, c1, c2, tick], false)).toEqual({ ended: PRINTS, wrong: {} })
  }, 60_000)

  it('the latest one ends: no printer is left on a closed socket', async () => {
    expect((await walk(true, ['c0', 'c1'], [c0], [c1, ends('c1')])).wrong).toEqual({})
    expect((await walk(false, ['c1', 'c2'], [], [c1, c2, ends('c2')])).wrong).toEqual({})
    expect((await walk(false, ['c0', 'c1'], [c0], [c1, ends('c1'), tick])).wrong).toEqual({})
  }, 60_000)

  it('the device is taken off the till meanwhile: told so, or it prints until the tick', async () => {
    expect(await walk(false, ['c1', 'c2'], [], [c1, c2, isTakenOff])).toEqual({ ended: ['device_taken_off', 'prints'], wrong: {} })
  }, 60_000)

  it('of two tills one has the device, and the other is told that it is in use', async () => {
    const b = reg('b', 'B')
    const inUse = ['prints', 'refused: bridge_in_use']
    expect(await walk(true, ['a', 'b'], [], [reg('a'), b])).toEqual({ ended: inUse, wrong: {} })
    expect(await walk(true, ['c0', 'b'], [c0], [b, ends('c0')])).toEqual({ ended: inUse, wrong: {} })
  }, 60_000)
})
