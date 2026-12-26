import { join } from 'node:path'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { registerPrinter } from 'fiscal/fiscal-device.service'
import type { AutoCloseOutcome } from 'api/src/invoicing/lib/session-auto-close'
import { testDbUri } from '../setup'
import type { TillWorld } from './till-world'

/**
 * #1608: a second process of the API on this test's database, whose one simulated device it reaches over HTTP
 * (`second-till.script.ts`). A request in it can be stopped at a named place and let go, while this process does what
 * another run does meanwhile.
 */
export interface Answer { status: number; json: any }

export async function secondTill() {
  const waiting: Array<{ key: string; resolve: (v: any) => void; reject: (e: Error) => void }> = []
  const early: any[] = []
  const heard = (m: any) => {
    const at = waiting.findIndex(w => w.key in m)
    if (at < 0) { early.push(m); return }
    const [w] = waiting.splice(at, 1)
    w.resolve(m[w.key])
  }
  const next = <T>(key: string, ms = 60_000) => new Promise<T>((resolve, reject) => {
    const at = early.findIndex(m => key in m)
    if (at >= 0) { resolve(early.splice(at, 1)[0][key]); return }
    const timer = setTimeout(() => reject(new Error(`the second process did not say "${key}"; it said ${JSON.stringify(early).slice(0, 600)}`)), ms)
    waiting.push({ key, resolve: v => { clearTimeout(timer); resolve(v) }, reject })
  })
  const child = Bun.spawn(['bun', join(import.meta.dir, 'second-till.script.ts')], {
    env: { ...process.env, MONGODB_URI: testDbUri() }, stdout: 'ignore', stderr: 'inherit', ipc: heard,
  })
  await next('up')

  let w: TillWorld | undefined
  let open: Promise<unknown> | undefined
  let last: 'here' | 'there' = 'here'
  const wire = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const frame = Buffer.from(await req.arrayBuffer())
      // Two drivers count their frames apart: the device takes a number twice in a row for a repeat only from one of them.
      if (last !== 'there') { w!.sim!.lastSeq = null; last = 'there' }
      try {
        return new Response(new Uint8Array(await w!.sim!.exchange(frame)))
      } catch (e: any) {
        return new Response(e?.message ?? 'no answer', { status: 502 })
      }
    },
  })

  return {
    /** The world whose device it prints on from here. `holds`: as the one process that holds that device (`fiscal_presence`). */
    async joins(world: TillWorld, opts: { holds?: boolean } = {}) {
      w = world
      last = 'here'
      registerPrinter(world.deviceId, new EltradeFiscalPrinter(frame => {
        if (last !== 'here') { world.sim!.lastSeq = null; last = 'here' }
        return world.sim!.exchange(frame)
      }, world.deviceId))
      // A test that failed halfway left its request standing there: it goes on first, and its answer is nobody's.
      if (open) { child.send({ goOn: true }); await open.catch(() => {}) }
      waiting.length = early.length = 0
      child.send({ device: world.deviceId, wire: `http://127.0.0.1:${wire.port}/`, ...(opts.holds ? { holds: { orgId: world.orgId, deviceNumber: 'ED123456' } } : {}) })
      await next('ready')
    },
    /** A request in the second process, stopped at `stop`: resolves once it stands there. `answer` once it is let go. */
    async stopped(path: string, body: unknown, key: string | undefined, stop: string) {
      child.send({
        stop, url: `http://localhost/api/org/${w!.orgId}${path}`, method: 'POST', body: JSON.stringify(body ?? {}),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${w!.token}`, ...(key ? { 'idempotency-key': key } : {}) },
      })
      const answer = next<Answer>('answer')
      open = answer.finally(() => { open = undefined })
      open.catch(() => {})
      const first = await Promise.race([next<string>('stopped').then(at => ({ at })), answer.then(a => ({ a }))])
      if (!('at' in first)) throw new Error(`it never came to "${stop}": ${JSON.stringify(first.a)}`)
      // `onTime`: it was held up only, and what it holds is still its own. `by`: how long it stood, by its own clock.
      return { goOn: (opts: { onTime?: boolean; by?: number } = {}) => { child.send({ goOn: true, ...opts }); return answer } }
    },
    /** The automatic close's pass in the second process (#1646). */
    async ticks(now: Date) {
      child.send({ tick: now.toISOString() })
      return next<AutoCloseOutcome[]>('ticked')
    },
    /** The same, stopped at `stop`: resolves once it stands there. */
    async stoppedTick(now: Date, stop: string) {
      child.send({ tick: now.toISOString(), stop })
      await next<string>('stopped')
      return { goOn: (opts: { onTime?: boolean } = {}) => { child.send({ goOn: true, ...opts }); return next<AutoCloseOutcome[]>('ticked') } }
    },
    async stop() {
      wire.stop(true)
      child.kill()
      await child.exited
    },
  }
}
export type SecondTill = Awaited<ReturnType<typeof secondTill>>
