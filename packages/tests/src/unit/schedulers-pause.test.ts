/**
 * #1283 (FR-20 B52): the pause of the schedulers for a handover's drain (`scheduler/registry.ts#pauseSchedulers`, the
 * control socket's `POST /drain` and `/drain/end`). Its worst outcomes: a job that never runs again, a run lost or made
 * twice, a write cut with the network calls. On the registry itself, a real host that never answers, a real socket.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forgetClockVerification, verifyClock } from 'fiscal/clock'
import { registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { syncAllFiscalDevices } from 'fiscal/time-sync.service'
import { countWork, workInFlight } from 'services/background/work-in-flight'
import * as shadow from 'services/biz/accounting-books/shadow-nightly.service'
import * as backup from 'services/biz/backup/backup-runner.service'
import * as digest from 'services/biz/digest/digest-runner.service'
import * as numbers from 'services/biz/invoice-number-check.service'
import { fetchWithTimeout } from 'services/biz/outbound-fetch'
import { RunPausedError, asRun, leaveTheRest, neverCut } from 'services/scheduler/run-signal'
import {
  PAUSE_LEASE_MS, PAUSE_MAX_MS, beginByItself, haltSchedulers, newSchedulerHealth, pauseSchedulers, resumeSchedulers, runTick, runningTicks,
  schedulerHealth, schedulersPaused, startSchedulers, stopSchedulers, useLeaseTaker, type SchedulerDef,
} from 'services/scheduler/registry'
import { atWork } from '../../../api/src/front/at-work'
import { startControlSocket } from '../../../api/src/front/control-socket'
import { waitForWork } from '../../../api/src/front/graceful-stop'
import { scheduledJobs } from '../../../api/src/scheduled-jobs'
import { captureRejection } from '../helpers/capture-rejection'

/** Takes a connection and never answers. */
const sockets: Array<{ end: () => unknown }> = []
const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { sockets.push(s) }, data() {} } })
const SILENT = `http://127.0.0.1:${silent.port}/x`
/** Sends its head and one byte, and no more. */
const halfway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1)) } })) })
afterAll(() => { silent.stop(true); halfway.stop(true) })

/** The clock of the pause, moved on: its timers stay behind, as after a process that stood still. */
const realNow = performance.now
let ahead = 0
beforeAll(() => { performance.now = () => realNow.call(performance) + ahead })
afterAll(() => { performance.now = realNow })
afterEach(() => { stopSchedulers(); ahead = 0 })

const job = (name: string, tick: SchedulerDef['tick'], where: SchedulerDef['where'] = 'every-pod') => {
  const def: SchedulerDef = { name, intervalMs: 60_000, where, tick }
  const h = newSchedulerHealth(def)
  return { h, tick: (due?: Date) => runTick(def, h, due) }
}
async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (cond()) return; await Bun.sleep(10) }
  throw new Error(`never: ${what}`)
}
const settled = () => until('nothing runs', () => runningTicks().length === 0)

describe('a run that is due in the pause', () => {
  test('is made after it, once, with the moment it was first due, in the order of the schedulers', async () => {
    const made: string[] = []
    const dues: Date[] = []
    await startSchedulers([
      { name: 'backup', where: 'every-pod', intervalMs: 60_000, tick: async due => { made.push('backup'); dues.push(due) } },
      { name: 'retention', where: 'every-pod', intervalMs: 60_000, tick: async () => { made.push('retention') } },
    ])
    const [backup, retention] = schedulerHealth()
    const backupDef: SchedulerDef = { name: 'backup', where: 'every-pod', intervalMs: 60_000, tick: async due => { made.push('backup'); dues.push(due) } }
    const retentionDef: SchedulerDef = { name: 'retention', where: 'every-pod', intervalMs: 60_000, tick: async () => { made.push('retention') } }
    pauseSchedulers()
    const first = new Date('2026-12-23T01:59:59Z')
    await runTick(retentionDef, retention)
    await runTick(backupDef, backup, first)
    await runTick(backupDef, backup, new Date('2026-12-23T02:00:05Z'))
    expect({ made, putOff: backup.putOff, runs: backup.runs }).toEqual({ made: [], putOff: 2, runs: 0 })
    expect(resumeSchedulers()).toBe(2)
    await settled()
    expect({ made, dues }).toEqual({ made: ['backup', 'retention'], dues: [first] })
    // Nothing of it is left for a second time.
    expect(resumeSchedulers()).toBe(0)
    pauseSchedulers()
    resumeSchedulers()
    await settled()
    expect(made).toEqual(['backup', 'retention'])
  })

  test('the pause that comes while its lease is asked for puts it off too', async () => {
    let made = 0
    let answer!: (held: boolean) => void
    useLeaseTaker(() => new Promise(r => { answer = r }))
    const j = job('postings', async () => { made++ }, 'one')
    const tick = j.tick()
    pauseSchedulers()
    answer(true)
    await tick
    expect(made).toBe(0)
    useLeaseTaker(async () => true)
    resumeSchedulers()
    await settled()
    expect(made).toBe(1)
  })

  test('no pause asked: a run is as it was, and its health says nothing of one', async () => {
    let got: Date | undefined
    const j = job('x', async due => { got = due })
    await j.tick()
    expect(Math.abs(Date.now() - got!.getTime())).toBeLessThan(5_000)
    expect(Object.keys(j.h).filter(k => k === 'putOff' || k === 'cutShort')).toEqual([])
    expect(resumeSchedulers()).toBe(0)
  })
})

test('the four jobs that ask for their hour are asked it of the moment they were due, not of the clock', async () => {
  const due = new Date('2026-01-05T23:59:58Z')
  const jobs = await scheduledJobs()
  const wired = [
    ['daily-digest', digest, 'digestTick', (d: Date) => [d]],
    ['backup', backup, 'backupTick', (d: Date) => [d]],
    ['shadow-sales', shadow, 'shadowNightlyTick', (d: Date) => [{ now: d }]],
    ['invoice-number-check', numbers, 'invoiceNumberCheckTick', (d: Date) => [{ now: d }]],
  ] as const
  for (const [name, module, tick, args] of wired) {
    const spy = spyOn(module as Record<string, any>, tick).mockImplementation(async () => undefined)
    try {
      const def = jobs.find(j => j.name === name)!
      await def.load!()
      await def.tick(due)
      expect({ name, calls: spy.mock.calls }).toEqual({ name, calls: [args(due)] as any })
    } finally {
      spy.mockRestore()
    }
  }
})

describe('no pause outlives the supervisor that asked for it', () => {
  test('a PC that slept in the pause: its ticks come before the pause\'s own timer, and nothing is made twice at once', async () => {
    let atOnce = 0
    let most = 0
    let backups = 0
    await startSchedulers([{
      name: 'backup', where: 'every-pod', intervalMs: 200,
      tick: async () => { backups++; most = Math.max(most, ++atOnce); await Bun.sleep(100); atOnce-- },
    }])
    pauseSchedulers()
    await Bun.sleep(300)
    expect(backups).toBe(0)
    // Nothing of this process moves, and its clock goes on.
    Bun.sleepSync(PAUSE_LEASE_MS)
    await until('it was made', () => backups > 0)
    expect({ most, paused: schedulersPaused() }).toEqual({ most: 1, paused: false })
  }, 40_000)

  test('its own timer ends it, and what was due runs', async () => {
    let made = 0
    const j = job('digest', async () => { made++ })
    expect(pauseSchedulers()).toBe(PAUSE_LEASE_MS)
    await j.tick()
    await Bun.sleep(PAUSE_LEASE_MS - 1_500)
    expect(made).toBe(0)
    await Bun.sleep(2_000)
    expect(made).toBe(1)
  }, 30_000)

  test('and with no timer, the next tick of any job does', async () => {
    const made: string[] = []
    const digest = job('digest', async () => { made.push('digest') })
    const other = job('other', async () => { made.push('other') })
    pauseSchedulers()
    await digest.tick()
    ahead += PAUSE_LEASE_MS
    await other.tick()
    await settled()
    expect(made.sort()).toEqual(['digest', 'other'])
  })

  test('asked again it is renewed, and never past the longest pause: then what was due runs before another', async () => {
    let made = 0
    const j = job('digest', async () => { made++ })
    pauseSchedulers()
    await j.tick()
    let asked = 0
    while (made === 0 && asked < 100) {
      ahead += 5_000
      asked++
      pauseSchedulers()
      if (asked === 5) expect({ paused: schedulersPaused(), made }).toEqual({ paused: true, made: 0 })
      await Bun.sleep(0)
    }
    expect({ made, asked }).toEqual({ made: 1, asked: PAUSE_MAX_MS / 5_000 })
  })
})

describe('a run at work when the pause comes', () => {
  test('its call to another server ends, its write goes to its end, and it is made again, once', async () => {
    const wrote: string[] = []
    let answers = false
    const j = job('outbox', async () => {
      const write = Bun.sleep(300).then(() => { wrote.push('whole') })
      if (!answers) await fetchWithTimeout(SILENT, {}, { timeoutMs: 60_000 }).catch(() => { /* swallowed, as many jobs do */ })
      await write
    })
    const began = realNow.call(performance)
    const run = j.tick()
    await Bun.sleep(50)
    pauseSchedulers()
    await run
    expect(realNow.call(performance) - began).toBeLessThan(5_000)
    expect(wrote).toEqual(['whole'])
    expect({ failures: j.h.failures, cutShort: j.h.cutShort, ok: j.h.lastOkAt }).toEqual({ failures: 1, cutShort: 1, ok: undefined })
    answers = true
    resumeSchedulers()
    await settled()
    expect({ wrote, runs: j.h.runs, error: j.h.lastError }).toEqual({ wrote: ['whole', 'whole'], runs: 2, error: undefined })
  })

  test('one it would begin is not begun, an answer half read ends, and one that must not be cut is not', async () => {
    let begun = 0
    const seen: unknown[] = []
    const j = job('x', async () => {
      const half = await fetchWithTimeout(`http://127.0.0.1:${halfway.port}/`, {}, { timeoutMs: 60_000 })
      seen.push(await captureRejection(half.text()))
      seen.push(await captureRejection(fetchWithTimeout('http://x.test/', {}, { timeoutMs: 1_000, fetchImpl: async () => { begun++; return new Response('') } })))
      seen.push(await neverCut(() => fetchWithTimeout('http://x.test/', {}, { timeoutMs: 1_000, fetchImpl: async (_u, i) => new Response(String(i!.signal!.aborted)) })).then(r => r.text()))
      seen.push(leaveTheRest())
    })
    const run = j.tick()
    await Bun.sleep(100)
    pauseSchedulers()
    await run
    expect(begun).toBe(0)
    expect([seen[0] instanceof RunPausedError, seen[1] instanceof RunPausedError, seen[2], seen[3]]).toEqual([true, true, 'false', true])
  })

  test('the clock\'s ask of its time sources ends as well', async () => {
    const source = { name: 'silent', url: SILENT, precisionMs: 1, read: async () => null }
    let took = 0
    const j = job('fiscal-time-sync', async () => {
      const began = realNow.call(performance)
      await verifyClock({ sources: [source] })
      took = realNow.call(performance) - began
    })
    const run = j.tick()
    await Bun.sleep(50)
    pauseSchedulers()
    await run
    forgetClockVerification()
    expect(took).toBeLessThan(2_000)
    expect(j.h.cutShort).toBe(1)
  })

  test('and so does the reading of the last source\'s answer', async () => {
    const source = { name: 'halfway', url: `http://127.0.0.1:${halfway.port}/`, precisionMs: 1, read: async (res: Response) => Number(await res.text()) }
    const j = job('fiscal-time-sync', () => verifyClock({ sources: [source] }))
    const run = j.tick()
    await Bun.sleep(100)
    pauseSchedulers()
    await run
    forgetClockVerification()
    expect(j.h.cutShort).toBe(1)
  })

  test('the time sync asks no device in the pause', async () => {
    const asked: string[] = []
    const source = { name: 'x', url: 'http://x.test/', precisionMs: 1, read: async () => Date.now() }
    await verifyClock({ sources: [source], fetch: (async () => new Response('')) as unknown as typeof fetch })
    registerPrinter('pause-test-device', { readDateTime: async () => { asked.push('read'); return new Date() }, syncDateTime: async () => { asked.push('set') } } as any)
    try {
      const run = { signal: AbortSignal.abort(), cut: false }
      expect(await asRun(run, () => syncAllFiscalDevices())).toEqual({ set: [], held: [] })
      expect({ asked, again: run.cut }).toEqual({ asked: [], again: true })
      expect((await syncAllFiscalDevices()).set).toEqual(['pause-test-device'])
    } finally {
      unregisterPrinter('pause-test-device')
      forgetClockVerification()
    }
  })

  test('a call of a request, or of a person\'s own task, is not cut', async () => {
    const j = job('x', () => Bun.sleep(200))
    const run = j.tick()
    const request = fetchWithTimeout(SILENT, {}, { timeoutMs: 700 })
    pauseSchedulers()
    const err = await captureRejection(request)
    expect((err as Error).name).toBe('OutboundTimeoutError')
    await run
    // Nor is a run that called nobody: it ended as ever, and is not made again.
    expect({ failures: j.h.failures, again: resumeSchedulers() }).toEqual({ failures: 0, again: 0 })
  })

  test('one that lost no call goes on after a pause that was called off: its calls go through, and it is made once', async () => {
    let free!: () => void
    const got: unknown[] = []
    const j = job('replication', async () => {
      await new Promise<void>(r => { free = r })
      got.push(leaveTheRest())
      got.push(await fetchWithTimeout('http://x.test/', {}, { timeoutMs: 1_000, fetchImpl: async (_u, i) => new Response(String(i!.signal!.aborted)) }).then(r => r.text()))
      await fetchWithTimeout(SILENT, {}, { timeoutMs: 60_000 }).catch(() => { got.push('cut') })
    })
    const run = j.tick()
    pauseSchedulers()
    resumeSchedulers()
    free()
    await until('its call waits', () => got.length === 2)
    expect({ got, runs: j.h.runs, cutShort: j.h.cutShort }).toEqual({ got: [false, 'false'], runs: 1, cutShort: undefined })
    // And the next pause ends its calls as the first would have.
    pauseSchedulers()
    await run
    expect({ last: got[2], cutShort: j.h.cutShort }).toEqual({ last: 'cut', cutShort: 1 })
  })

  test('one whose call was cut begins no other, though the pause is over before it hears of it, and is made again', async () => {
    let n = 0
    let begun = 0
    const j = job('outbox', async () => {
      if (++n > 1) return
      await fetchWithTimeout(SILENT, {}, { timeoutMs: 60_000 }).catch(() => { /* swallowed, as many jobs do */ })
      await fetchWithTimeout('http://x.test/', {}, { timeoutMs: 1_000, fetchImpl: async () => { begun++; return new Response('') } }).catch(() => { /* as above */ })
    })
    const run = j.tick()
    await Bun.sleep(50)
    pauseSchedulers()
    resumeSchedulers()
    await run
    await settled()
    expect({ n, begun, cutShort: j.h.cutShort }).toEqual({ n: 2, begun: 0, cutShort: 1 })
  })

  test('one that ends after the pause is made again then, not lost', async () => {
    let free!: () => void
    let n = 0
    let begun = 0
    const j = job('x', async () => {
      if (++n > 1) return
      await captureRejection(fetchWithTimeout(SILENT, {}, { timeoutMs: 60_000 }))
      await new Promise<void>(r => { free = r })
      await captureRejection(fetchWithTimeout('http://x.test/', {}, { timeoutMs: 1_000, fetchImpl: async () => { begun++; return new Response('') } }))
    })
    const run = j.tick()
    await Bun.sleep(30)
    pauseSchedulers()
    await until('its call ended', () => !!free)
    resumeSchedulers()
    expect(n).toBe(1)
    free()
    await run
    await settled()
    expect({ n, runs: j.h.runs, begun }).toEqual({ n: 2, runs: 2, begun: 0 })
  })
})

describe('what a timer begins by itself (an owed Z)', () => {
  test('waits for the end of the pause, once for each device, and is counted from its first step', async () => {
    const begun: string[] = []
    const begin = (device: string) => beginByItself('owed-z', device, async () => { begun.push(device); await Bun.sleep(50) })
    pauseSchedulers()
    begin('d1'); begin('d1'); begin('d2')
    await Bun.sleep(20)
    expect(begun).toEqual([])
    expect(resumeSchedulers()).toBe(2)
    expect({ begun, counted: atWork(null).work.map(w => `${w.what} ${w.name}`) }).toEqual({ begun: ['d1', 'd2'], counted: ['timer owed-z', 'timer owed-z'] })
    await until('they ended', () => workInFlight().length === 0)
    begin('d1')
    expect(begun).toEqual(['d1', 'd2', 'd1'])
    await until('it ended', () => workInFlight().length === 0)
  })

  test('a timer that comes after a sleep, and so ends the pause itself, begins what it held back once', async () => {
    const begun: string[] = []
    const begin = (device: string) => beginByItself('owed-z', device, async () => { begun.push(device) })
    pauseSchedulers()
    begin('d1')
    ahead += PAUSE_LEASE_MS
    begin('d1')
    expect(begun).toEqual(['d1'])
    begin('d1')
    expect(begun).toEqual(['d1', 'd1'])
  })

  test('nothing begins once the stop has halted the schedulers, neither at the end of a pause', async () => {
    const begun: string[] = []
    const j = job('backup', async () => { begun.push('backup') })
    pauseSchedulers()
    await j.tick()
    beginByItself('owed-z', 'd1', async () => { begun.push('z') })
    haltSchedulers()
    beginByItself('owed-z', 'd2', async () => { begun.push('z2') })
    expect(resumeSchedulers()).toBe(0)
    beginByItself('owed-z', 'd3', async () => { begun.push('z3') })
    await Bun.sleep(20)
    expect(begun).toEqual([])
  })
})

test('the graceful stop waits for an audit entry still being written, and for what a timer began; not for a task', async () => {
  for (const [kind, waits] of [['audit', true], ['timer', true], ['event', false]] as const) {
    let free!: () => void
    const work = countWork(kind, 'x', () => new Promise<void>(r => { free = r }))
    let over = false
    const wait = waitForWork({ waitMs: 5_000, role: 'master', fiscal: () => 0, handlers: () => 0 }).then(left => { over = true; return left })
    await Bun.sleep(150)
    expect({ kind, over }).toEqual({ kind, over: !waits })
    free()
    await work
    expect(await wait).toEqual({ fiscal: 0, requests: 0 })
  }
})

describe('the control socket', () => {
  const SECRET = 'schedulers-pause-secret'
  let dir: string
  const closers: Array<() => void> = []
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'lgr-sp-')) })
  afterAll(() => {
    for (const c of closers) c()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  const open = (name: string, drain: boolean) => {
    const socket = join(dir, name)
    closers.push(startControlSocket(socket, SECRET, {
      status: () => ({}), stop: () => {}, work: () => atWork(null),
      ...(drain ? { drain: { begin: () => ({ paused: true, leaseMs: pauseSchedulers() }), end: () => ({ paused: false, begun: resumeSchedulers() }) } } : {}),
    }).close)
    return async (path: string, method = 'POST', secret = SECRET) => {
      const r = await fetch(`http://lgr-api${path}`, { method, unix: socket, headers: { 'x-lgr-front': secret } } as any)
      return { status: r.status, body: await r.json() as any }
    }
  }

  test('pauses, says so with what is at work, and ends it', async () => {
    const ask = open('a.sock', true)
    let made = 0
    const j = job('backup', async () => { made++ })
    expect((await ask('/drain', 'POST', 'another')).status).toBe(403)
    expect((await ask('/drain', 'GET')).status).toBe(404)
    expect((await ask('/work', 'GET')).body).toEqual({ idle: true, paused: false, count: 0, work: [] })
    expect(await ask('/drain')).toEqual({ status: 200, body: { paused: true, leaseMs: PAUSE_LEASE_MS } })
    await j.tick()
    expect((await ask('/work', 'GET')).body).toEqual({ idle: true, paused: true, count: 0, work: [] })
    expect(await ask('/drain/end')).toEqual({ status: 200, body: { paused: false, begun: 1 } })
    await settled()
    expect(made).toBe(1)
    // A pause that is over: said so by the next look, whatever its timer did.
    await ask('/drain')
    ahead += PAUSE_LEASE_MS
    expect((await ask('/work', 'GET')).body.paused).toBe(false)
  })

  test('has no such ask where the API gives none (global, a standby)', async () => {
    const ask = open('b.sock', false)
    expect([(await ask('/drain')).status, (await ask('/drain/end')).status, schedulersPaused()]).toEqual([404, 404, false])
  })
})
