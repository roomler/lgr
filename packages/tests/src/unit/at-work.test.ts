/**
 * #1283 (FR-20 B52): the API's word on whether anything is still at work (`front/at-work.ts`, the control socket's
 * `GET /work`), which a handover's drain will lean on. Its worst answer is "nothing" while a booking runs; the next is
 * never to say "nothing", which would call every handover off. On a real listener and a real control socket.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import { fiscalOperation } from 'fiscal/in-flight'
import { BackgroundTask } from 'db/models'
import { completeJob, failJob } from 'services/background/task.service'
import { taskStore } from 'services/background/task.store'
import { countWork } from 'services/background/work-in-flight'
import { eventBus } from 'services/events/event-bus'
import { newSchedulerHealth, runTick, stopSchedulers, useLeaseTaker } from 'services/scheduler/registry'
import { NAMED_MAX, atWork, type AtWork } from '../../../api/src/front/at-work'
import { startControlSocket } from '../../../api/src/front/control-socket'
import { gracefulStop, resetGracefulStopForTests } from '../../../api/src/front/graceful-stop'
import { countHandlers, requestName } from '../../../api/src/front/handlers-in-flight'

const SECRET = 'at-work-test-secret'
const ORG = '65f0c0ffee65f0c0ffee65f0'

/** What the work of the test waits for; `free()` lets all of it go. */
let waiting: Array<() => void> = []
const held = () => new Promise<void>(r => { waiting.push(r) })
const free = () => { for (const go of waiting.splice(0)) go() }

const app = new Elysia()
  .wrap(countHandlers)
  .post('/api/org/:orgId/sale', async () => { await held(); return 'booked' })
  .get('/file', () => new Response(new ReadableStream({
    async start(c) { c.enqueue(new Uint8Array(4)); await held(); c.enqueue(new Uint8Array(4)); c.close() },
  })))

let dir: string
let socket: string
let ctl: { close: () => void }
beforeAll(() => {
  app.listen({ port: 0, hostname: '127.0.0.1' })
  dir = mkdtempSync(join(tmpdir(), 'lgr-aw-'))
  socket = join(dir, 'a.sock')
  ctl = startControlSocket(socket, SECRET, {
    status: () => ({}),
    stop: () => {},
    work: () => atWork(app.server),
    backup: async () => { await held(); return { ok: true } },
    serve: async () => { await held(); return { serving: false } },
    replication: { status: async () => ({}), page: async () => { await held(); return { status: 204 } }, resend: async () => { await held(); return { journaled: 1 } } },
  })
})
afterAll(() => {
  free()
  ctl.close()
  app.server?.stop(true)
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const control = (path: string, method = 'GET', secret = SECRET) =>
  fetch(`http://lgr-api${path}`, { method, unix: socket, headers: { 'x-lgr-front': secret } } as any)
/** The drain's ask. */
const work = async () => (await (await control('/work')).json()) as AtWork
const names = (w: AtWork) => w.work.map(i => `${i.what} ${i.name}`)
async function until(what: string, cond: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 300; i++) { if (await cond()) return; await Bun.sleep(10) }
  throw new Error(`never: ${what}`)
}
const idle = async () => (await work()).idle
const NOTHING: AtWork = { idle: true, paused: false, count: 0, work: [] }

beforeEach(async () => {
  taskStore.clear()
  stopSchedulers()
  await until('nothing of another test runs', idle)
})

/** `begin` starts work that waits for `free()`: named while it runs, with its time, and gone as it ends. */
async function namedWhileItRuns(begin: () => unknown, name: string): Promise<void> {
  void begin()
  await until(`${name} is said`, async () => names(await work()).includes(name))
  await Bun.sleep(30)
  const said = await work()
  expect({ idle: said.idle, count: said.count, names: names(said) }).toEqual({ idle: false, count: 1, names: [name] })
  expect(said.work[0].ms).toBeGreaterThanOrEqual(25)
  expect(said.work[0].ms).toBeLessThan(60_000)
  free()
  await until(`${name} ended`, idle)
  expect(await work()).toEqual(NOTHING)
}

const task = (id: string, status = 'processing', type = 'doc-import-commit') =>
  taskStore.set(id, { id, orgId: ORG, userId: 'u', type, status, params: {}, progress: 0, logs: [], startedAt: new Date(0), createdAt: new Date(0) } as any)

describe('what is at work is named, with how long it has run', () => {
  test('a request whose client has gone, with no id, query or token of it', async () => {
    let client!: Socket
    await namedWhileItRuns(async () => {
      client = connect(app.server!.port!, '127.0.0.1', () => client.write(`POST /api/org/${ORG}/sale?token=s3cret HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n`))
      client.on('error', () => {})
      await until('it runs', () => waiting.length === 1)
      client.destroy()
      await until('Bun forgot it', () => app.server!.pendingRequests === 0)
    }, 'request POST /api/org/:id/sale')
  })

  test('a request whose client waits for it, once: Bun\'s count holds it too', async () => {
    let answer!: Promise<Response>
    await namedWhileItRuns(async () => {
      answer = fetch(`http://127.0.0.1:${app.server!.port}/api/org/${ORG}/sale`, { method: 'POST' })
      await until('it runs', () => waiting.length === 1)
      expect(app.server!.pendingRequests).toBe(1)
    }, 'request POST /api/org/:id/sale')
    expect(await (await answer).text()).toBe('booked')
  })

  test('an answer still being sent, whose handler has settled: how long is not known', async () => {
    const answer = await fetch(`http://127.0.0.1:${app.server!.port}/file`)
    await until('only the answer is left', async () => names(await work()).join() === 'answer 1 answer')
    expect(await work()).toEqual({ idle: false, paused: false, count: 1, work: [{ what: 'answer', name: '1 answer', ms: null }] })
    free()
    expect((await answer.arrayBuffer()).byteLength).toBe(8)
    await until('it is sent', idle)
  })

  test('fiscal work with no request', () => namedWhileItRuns(() => fiscalOperation(held), 'fiscal fiscal'))

  test('a scheduled job in mid-run, and never one another process holds', async () => {
    const def = (name: string) => ({ name, intervalMs: 1000, where: 'one' as const, tick: held })
    useLeaseTaker(async name => name === 'postings')
    await runTick(def('retention'), newSchedulerHealth(def('retention')))
    expect(await work()).toEqual(NOTHING)
    await namedWhileItRuns(() => runTick(def('postings'), newSchedulerHealth(def('postings'))), 'run postings')
  })

  test('the journal entry that follows a booking after its answer, a handler that throws too', async () => {
    const off = eventBus.on('invoice.posted', async () => { await held(); throw new Error('the posting failed') })
    try {
      await namedWhileItRuns(() => eventBus.emit('invoice.posted', { invoiceId: 'i', orgId: ORG, userId: 'u', direction: 'outgoing', total: 1, contactId: 'c' }), 'event invoice.posted')
    } finally {
      off()
    }
  })

  test('a background task until its last write is made, however it ends', async () => {
    const real = BackgroundTask.findByIdAndUpdate
    try {
      ;(BackgroundTask as any).findByIdAndUpdate = () => ({ exec: held })
      for (const end of [completeJob, failJob] as Array<(id: string, x: any) => Promise<void>>) {
        task('t1')
        await Bun.sleep(20)
        task('t1') // its progress, said
        // How long is since this process has it, whatever its row's dates and the machine's clock say.
        const said = await work()
        expect(names(said)).toEqual(['task doc-import-commit'])
        expect(said.work[0].ms!).toBeGreaterThanOrEqual(15)
        expect(said.work[0].ms!).toBeLessThan(60_000)
        await namedWhileItRuns(() => end('t1', 'x'), 'task doc-import-commit')
      }
    } finally {
      BackgroundTask.findByIdAndUpdate = real
    }
  })

  test('what the control socket was asked to write, its asker gone too; a mirror\'s page is not work', async () => {
    for (const path of ['/backup', '/replication/resend', '/serve']) {
      const asker = new AbortController()
      await namedWhileItRuns(async () => {
        void fetch(`http://lgr-api${path}`, { method: 'POST', unix: socket, headers: { 'x-lgr-front': SECRET }, signal: asker.signal } as any).catch(() => {})
        await until('it runs', () => waiting.length === 1)
        asker.abort()
      }, `control ${path}`)
    }
    const page = control('/replication/page', 'POST')
    await until('the page is read', () => waiting.length === 1)
    expect(await work()).toEqual(NOTHING)
    free()
    expect((await page).status).toBe(204)
  })
})

describe('it says that nothing is at work when nothing is', () => {
  test('after work of every kind has ended, a task that finished or was forgotten among it', async () => {
    for (const status of ['completed', 'failed', 'cancelled']) task(status, status)
    task('gone')
    taskStore.delete('gone')
    await countWork('event', 'x', () => { throw new Error('at once') }).catch(() => {})
    expect(await work()).toEqual(NOTHING)
  })

  test('the longest running first, and no more than are named; the count holds them all', async () => {
    const all = Array.from({ length: NAMED_MAX + 5 }, (_, i) => countWork('event', `e${i}`, held))
    const said = await work()
    expect({ idle: said.idle, count: said.count, named: said.work.length, first: said.work[0].name }).toEqual({ idle: false, count: NAMED_MAX + 5, named: NAMED_MAX, first: 'e0' })
    free()
    await Promise.all(all)
  })

  test('only to the supervisor', async () => {
    expect((await control('/work', 'GET', 'another')).status).toBe(403)
    expect((await control('/work', 'POST')).status).toBe(404)
  })
})

test('a request\'s name keeps the path\'s own words only', () => {
  const x = 'http://h:1'
  expect(requestName('GET', `${x}/api/v1/invite/Ab3-xYz_9/accept?email=a@b.c#f`)).toBe('GET /api/v1/invite/:id/accept')
  expect(requestName('GET', `${x}/api/org/${ORG}/files/INV%200001.pdf`)).toBe('GET /api/org/:id/files/:id')
  // Lowercase, and a digit in it: an id, a slug or a code, never a word of the path.
  expect(requestName('GET', `${x}/api/invite/k3f9ab/files/shop-24`)).toBe('GET /api/invite/:id/files/:id')
  expect(requestName('GET', x)).toBe('GET /')
  expect(requestName(undefined, undefined)).toBe('a request')
})

describe('POST /stop?onlyIfIdle=1: a handover\'s stop, refused while anything is at work', () => {
  const ask = (path: string, at: string) => fetch(`http://lgr-api${path}`, { method: 'POST', unix: at, headers: { 'x-lgr-front': SECRET } } as any)

  test('a print that began after the drain\'s last look is named and nothing stops; idle, it stops in the same turn', async () => {
    const said: string[] = []
    // Whether anything could have begun between the look and the stop.
    let between = false
    const at = join(dir, 's.sock')
    const own = startControlSocket(at, SECRET, {
      status: () => ({}),
      stop: () => { said.push(between ? 'stop, a turn later' : 'stop') },
      work: () => { between = false; queueMicrotask(() => { between = true }); return atWork(app.server) },
    })
    try {
      const print = fiscalOperation(held)
      const no = await ask('/stop?onlyIfIdle=1', at)
      expect(no.status).toBe(409)
      expect(await no.json()).toMatchObject({ code: 'at_work', idle: false, count: 1, work: [{ what: 'fiscal' }] })
      await Bun.sleep(30)
      expect(said).toEqual([])
      free()
      await print
      expect((await ask('/stop?onlyIfIdle=1', at)).status).toBe(202)
      expect(said).toEqual(['stop'])
      // Any other stop asks nobody.
      const print2 = fiscalOperation(held)
      expect((await ask('/stop', at)).status).toBe(202)
      await until('it stops', () => said.length === 2)
      free()
      await print2
    } finally {
      free()
      own.close()
    }
  })

  test('the supervisor gets its answer from an API whose stop has nothing to wait for and closes the socket at once', async () => {
    for (let i = 0; i < 20; i++) {
      const at = join(dir, 'g' + i + '.sock')
      let exited: number | undefined
      const own = startControlSocket(at, SECRET, {
        status: () => ({}),
        work: () => atWork(app.server),
        stop: reason => {
          void gracefulStop(reason, { waitMs: 100, closeControl: () => own.close(), disconnectDevices: async () => {}, stopCapture: async () => {}, disconnect: async () => {}, exit: code => { exited = code } })
        },
      })
      try {
        expect((await ask('/stop?onlyIfIdle=1', at)).status).toBe(202)
        await until('it exits', () => exited === 0)
      } finally {
        resetGracefulStopForTests()
      }
    }
  })
})
