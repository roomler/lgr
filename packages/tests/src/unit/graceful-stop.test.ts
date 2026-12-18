/**
 * FR-20.23 (plan step P1-3) — the API's graceful stop: what it waits for, and in what order.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { FISCAL_OPERATION_MAX_MS, fiscalOperation } from 'fiscal/in-flight'
import { CLOSE_LEASE_MS } from 'api/src/invoicing/controllers/pos.controller'
import { newSchedulerHealth, runTick, stopSchedulers, useLeaseReleaser, useLeaseTaker, type SchedulerDef } from 'services/scheduler/registry'
import { readFileSync } from 'node:fs'
import { config, nodeRole } from 'config'
import { join } from 'node:path'
import { TURN_WAIT_MS } from 'fiscal/device-turn'
import { REPORT_MAX_MS, SERVICE_CASH_MAX_MS } from 'fiscal/eltrade'
import { FISCAL_STOP_WAIT_MS, fiscalAnswer, fiscalStopWaitMs, gracefulStop, isStopping, resetGracefulStopForTests, waitForWork } from '../../../api/src/front/graceful-stop'

afterEach(() => {
  resetGracefulStopForTests()
  stopSchedulers()
})

function harness(pending = 0) {
  const events: string[] = []
  const server = {
    pendingRequests: pending,
    stop: (close?: boolean) => { events.push(`listener stopped (close=${close})`) },
  }
  let exitCode: number | undefined
  const exited = new Promise<number>(resolve => {
    const deps = {
      server,
      waitMs: 2000,
      closeControl: () => events.push('control closed'),
      disconnect: async () => { events.push('database closed') },
      stopCapture: async () => { events.push('capture stopped') },
      exit: (code: number) => { exitCode = code; events.push(`exit ${code}`); resolve(code) },
    }
    ;(harness as any).deps = deps
  })
  return { events, server, exited, deps: (harness as any).deps, code: () => exitCode }
}

describe('gracefulStop', () => {
  test('stops listening first, keeps open connections, and exits 0 last', async () => {
    const h = harness()
    await gracefulStop('test', h.deps)
    expect(await h.exited).toBe(0)
    expect(h.events[0]).toBe('listener stopped (close=false)')
    expect(h.events.slice(-3)).toEqual(['control closed', 'database closed', 'exit 0'])
  })

  test('waits for a receipt in flight before it disconnects anything', async () => {
    const h = harness()
    let printed = false
    const receipt = fiscalOperation(async () => {
      await Bun.sleep(300)
      printed = true
      h.events.push('receipt printed')
    })
    const started = Date.now()
    await gracefulStop('test', h.deps)
    await receipt
    expect(printed).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(h.events.indexOf('receipt printed')).toBeLessThan(h.events.indexOf('control closed'))
  })

  test('waits for the requests being served, and gives up at its deadline', async () => {
    const h = harness(1)
    h.deps.waitMs = 300
    const started = Date.now()
    await gracefulStop('test', h.deps)
    expect(Date.now() - started).toBeGreaterThanOrEqual(280)
    expect(h.code()).toBe(0)
  })

  test('gives back the leases of its schedulers and stops the capture, before the database closes', async () => {
    const h = harness()
    const given: string[][] = []
    useLeaseTaker(async () => true, 'host#1')
    useLeaseReleaser(async (names, holder) => {
      given.push(names)
      h.events.push(`leases of ${holder} given back: ${names.join(',')}`)
      return names.length
    })
    const def: SchedulerDef = { name: 'job-o', intervalMs: 10_000, where: 'one', tick: async () => {} }
    await runTick(def, newSchedulerHealth(def))
    await gracefulStop('test', h.deps)
    expect(given).toEqual([['job-o']])
    const at = (e: string) => h.events.indexOf(e)
    expect(at('leases of host#1 given back: job-o')).toBeGreaterThan(at('listener stopped (close=false)'))
    expect(at('capture stopped')).toBeGreaterThan(at('leases of host#1 given back: job-o'))
    expect(at('database closed')).toBeGreaterThan(at('capture stopped'))
  })

  test('a capture that does not answer holds the stop up two seconds at most', async () => {
    const h = harness()
    h.deps.stopCapture = () => new Promise(() => {})
    const started = Date.now()
    await gracefulStop('test', h.deps)
    expect(Date.now() - started).toBeLessThan(3000)
    expect(h.code()).toBe(0)
  })

  /** B44 (the fresh review of #1370, F7): what comes after the wait for work stays inside the supervisor's 15 s. */
  test('bridges and devices that do not answer hold the stop up two seconds each at most', async () => {
    const h = harness()
    h.deps.closeBridges = () => new Promise(() => {})
    h.deps.disconnectDevices = () => new Promise(() => {})
    const started = Date.now()
    await gracefulStop('test', h.deps)
    // 2 s each, and slack for a loaded runner; without the bound it never ends.
    expect(Date.now() - started).toBeLessThan(6000)
    expect(h.events.slice(-3)).toEqual(['control closed', 'database closed', 'exit 0'])
  }, 15_000)

  test('a second stop while stopping is the same stop', async () => {
    const h = harness()
    const first = gracefulStop('control socket', h.deps)
    expect(isStopping()).toBe(true)
    const second = gracefulStop('SIGTERM', h.deps)
    expect(second).toBe(first)
    await first
    expect(h.events.filter(e => e.startsWith('exit'))).toEqual(['exit 0'])
  })
})

/**
 * B44: the stop waits for each fiscal operation in flight until it ends, its wait for the device's turn counted, up to
 * the longest an operation can take, and keeps the 25 s for requests that are not fiscal. On a fake clock: the wait
 * sleeps by moving it.
 */
describe('the stop waits for each fiscal operation (B44)', () => {
  const S = 1000
  function fakeClock() {
    const c = { t: 0, now: () => c.t, sleep: async (ms: number) => { c.t += ms } }
    return c
  }
  const deps = (clock: ReturnType<typeof fakeClock>, fiscalUntil: number, requests = 0) => ({
    server: { stop: () => {}, pendingRequests: requests },
    waitMs: 25 * S,
    fiscal: () => (clock.t < fiscalUntil ? 1 : 0),
    clock,
    // B44 W6, W6m: the long fiscal wait is a master's whose supervisor gave it (under systemd or the SCM).
    role: 'master' as const,
    fiscalWaitMs: FISCAL_STOP_WAIT_MS,
  })

  test('the cap is the turn wait and the Z of a close owing its float, the close\'s lease, and the long grace of the supervisor is built on it', () => {
    expect(FISCAL_STOP_WAIT_MS).toBe(TURN_WAIT_MS + 2 * SERVICE_CASH_MAX_MS + REPORT_MAX_MS)
    expect(FISCAL_STOP_WAIT_MS).toBe(1710 * S)
    // The fresh review of #1370, F3: the same cap as the close's lease, and as long as an operation is counted.
    expect(FISCAL_STOP_WAIT_MS).toBe(CLOSE_LEASE_MS)
    expect(FISCAL_STOP_WAIT_MS).toBe(FISCAL_OPERATION_MAX_MS)
    // The supervisor's long grace is this and 15 s: its constant must say the same number.
    const rs = readFileSync(join(import.meta.dir, '../../../server/src/config.rs'), 'utf8')
    const secs = rs.match(/pub const API_FISCAL_WAIT: std::time::Duration = std::time::Duration::from_secs\((\d+)\);/)
    expect(secs?.[1]).toBe(String(FISCAL_STOP_WAIT_MS / S))
  })

  test('a fiscal operation past 25 s, its turn wait with it, is waited for until it ends', async () => {
    const clock = fakeClock()
    // 330 s waiting for the device's turn behind a Z, then 600 s of its own.
    const left = await waitForWork(deps(clock, 930 * S))
    expect(left).toEqual({ fiscal: 0, requests: 0 })
    expect(clock.t).toBe(930 * S)
  })

  test('a request that is not fiscal keeps its 25 s', async () => {
    const clock = fakeClock()
    const left = await waitForWork(deps(clock, 0, 1))
    expect(left).toEqual({ fiscal: 0, requests: 1 })
    expect(clock.t).toBe(25 * S)
  })

  test('the request that carried a fiscal operation keeps its 25 s after the operation ends', async () => {
    const clock = fakeClock()
    const left = await waitForWork(deps(clock, 300 * S, 1))
    expect(left).toEqual({ fiscal: 0, requests: 1 })
    // From the last look that saw it, 100 ms before it ended.
    expect(clock.t).toBe(300 * S - 100 + 25 * S)
  })

  /** The fresh review of #1370, F7: the leases given back before the wait are inside it, not added to it. */
  test('the wait is counted from the stop\'s start, not from its own', async () => {
    const clock = fakeClock()
    clock.t = 2 * S
    expect(await waitForWork(deps(clock, Number.POSITIVE_INFINITY), 0)).toEqual({ fiscal: 1, requests: 0 })
    expect(clock.t).toBe(FISCAL_STOP_WAIT_MS)
    const plain = fakeClock()
    plain.t = 2 * S
    expect(await waitForWork(deps(plain, 0, 1), 0)).toEqual({ fiscal: 0, requests: 1 })
    expect(plain.t).toBe(25 * S)
  })

  test('an operation that never ends is given up at the longest an operation can take', async () => {
    const clock = fakeClock()
    const left = await waitForWork(deps(clock, Number.POSITIVE_INFINITY, 1))
    expect(left).toEqual({ fiscal: 1, requests: 1 })
    expect(clock.t).toBe(FISCAL_STOP_WAIT_MS)
  })
})

/**
 * B44 W6: what nothing proved before. The stop's own start is the one its wait counts from (the time it spent before
 * the wait, the listener's stop and the leases, is inside the wait, not added to it), and the control socket's
 * `GET /fiscal` reads the count of fiscal operations in flight, not a constant.
 */
describe('the stop\'s start and the fiscal answer (B44 W6)', () => {
  const S = 1000

  test('the stop waits from its own start: what it spent before the wait is inside the wait', async () => {
    const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms } }
    let exited: number | undefined
    await gracefulStop('test', {
      // The listener's stop takes 20 s of the stop's 25 (on the stop's clock), and a request never ends.
      server: { stop: () => { clock.t += 20 * S }, pendingRequests: 1 },
      waitMs: 25 * S,
      fiscal: () => 0,
      clock,
      closeBridges: async () => {},
      disconnectDevices: async () => {},
      stopCapture: async () => {},
      exit: code => { exited = code },
    })
    expect(exited).toBe(0)
    expect(clock.t).toBe(25 * S)
  })

  /**
   * B44 W6: off a master (global's pods: `terminationGracePeriodSeconds` 200, `LGR_STOP_WAIT_MS` 180 s, a 5 s preStop)
   * a fiscal operation in flight is waited for `waitMs` at most, as before B44: a 1710 s wait would be SIGKILLed
   * before the bridges close with 1012.
   */
  test('off a master, a fiscal operation in flight is waited for at most waitMs', async () => {
    const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms } }
    const left = await waitForWork({ server: { stop: () => {}, pendingRequests: 1 }, waitMs: 180 * S, fiscal: () => 1, clock, role: 'global', fiscalWaitMs: FISCAL_STOP_WAIT_MS })
    expect(left).toEqual({ fiscal: 1, requests: 1 })
    expect(clock.t).toBe(180 * S)
    expect(fiscalStopWaitMs('global', 180 * S, FISCAL_STOP_WAIT_MS)).toBe(180 * S)
    expect(fiscalStopWaitMs('master', 25 * S, FISCAL_STOP_WAIT_MS)).toBe(FISCAL_STOP_WAIT_MS)
    expect(fiscalStopWaitMs('master', 2000 * S, FISCAL_STOP_WAIT_MS)).toBe(2000 * S)
    // Never past the cap, whatever is given.
    expect(fiscalStopWaitMs('master', 25 * S, 9000 * S)).toBe(FISCAL_STOP_WAIT_MS)
  })

  /**
   * B44 W6m (the fresh review of #1375, F2): through the real wiring. `unified.ts` sets neither `role` nor
   * `fiscalWaitMs`, so the cloud's wait is decided by `nodeRole()` (global in this suite, as on global's pods) and
   * `config.stop.fiscalWaitMs` (unset: no supervisor gives it). Waited `waitMs` at most: a default that said master,
   * or a stopDeps that set either field, would bring back a 1710 s wait on a pod SIGKILLed at 200 s.
   */
  test('the cloud: with no role and nothing given, a fiscal operation in flight is waited for at most waitMs', async () => {
    expect(nodeRole()).toBe('global')
    expect(config.stop.fiscalWaitMs).toBeUndefined()
    const look = async (more: { fiscalWaitMs?: number }) => {
      const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms } }
      const left = await waitForWork({ server: { stop: () => {}, pendingRequests: 1 }, waitMs: 180 * S, fiscal: () => 1, clock, ...more })
      expect(left).toEqual({ fiscal: 1, requests: 1 })
      return clock.t
    }
    expect(await look({})).toBe(180 * S)
    // Even with the long wait given (a variable that should not be there): no role is global's here, not a master's.
    expect(await look({ fiscalWaitMs: FISCAL_STOP_WAIT_MS })).toBe(180 * S)
  })

  /**
   * B44 W6m (F1): a master whose supervisor gives nothing (the server image, whose runtime SIGKILLs the container at
   * 30 s; a supervisor no service manager runs) waits `waitMs`, as before B44: a role alone is not the long wait.
   */
  test('a master whose supervisor gives no long wait (the image) waits waitMs for a fiscal operation', async () => {
    const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms } }
    const left = await waitForWork({ server: { stop: () => {}, pendingRequests: 0 }, waitMs: 25 * S, fiscal: () => 1, clock, role: 'master' })
    expect(left).toEqual({ fiscal: 1, requests: 0 })
    expect(clock.t).toBe(25 * S)
    expect(fiscalStopWaitMs('master', 25 * S, undefined)).toBe(25 * S)
  })

  /** B44 W6m (F2): the stop `unified.ts` builds sets neither field, so the defaults above decide on every node. */
  test('the stop unified.ts builds sets neither role nor fiscalWaitMs', () => {
    const unified = readFileSync(join(import.meta.dir, '../../../api/src/unified.ts'), 'utf8').replace(/\r\n/g, '\n')
    const at = unified.indexOf('\nconst stopDeps = {\n')
    expect(at).toBeGreaterThan(0)
    const block = unified.slice(at, unified.indexOf('\n}\n', at) + 3)
    expect(block).toContain('  waitMs: config.stop.waitMs,\n')
    expect(block).not.toMatch(/^\s*(role|fiscalWaitMs)\b/m)
    expect(block).not.toContain('...')
    // And nothing added to it later.
    expect(unified).not.toMatch(/stopDeps\.(role|fiscalWaitMs)\b|stopDeps,\s*(role|fiscalWaitMs)\b/)
  })

  test('GET /fiscal answers the count in flight, and unified.ts serves it', async () => {
    expect(fiscalAnswer()).toEqual({ fiscalInFlight: 0 })
    let end!: () => void
    const op = fiscalOperation(() => new Promise<void>(r => { end = r }))
    expect(fiscalAnswer()).toEqual({ fiscalInFlight: 1 })
    end()
    await op
    expect(fiscalAnswer()).toEqual({ fiscalInFlight: 0 })
    const unified = readFileSync(join(import.meta.dir, '../../../api/src/unified.ts'), 'utf8')
    expect(unified).toContain('    fiscal: fiscalAnswer,')
  })
})
