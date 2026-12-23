/**
 * #1283 (FR-20 B52): the API's own count of its request handlers (`front/handlers-in-flight.ts`), and the stop that
 * waits for it. On a real listener: what Bun's `pendingRequests` says of a request is part of what is held here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import { HANDLER_MAX_MS, countHandlers, handlersInFlight } from '../../../api/src/front/handlers-in-flight'
import { waitForWork } from '../../../api/src/front/graceful-stop'

/** What a handler of the test waits for; `free()` lets every one go. */
let waiting: Array<() => void> = []
const held = () => new Promise<void>(r => { waiting.push(r) })
const free = () => { for (const go of waiting.splice(0)) go() }

// Built as `unified.ts` builds it: the wrap first, then hooks for every request, then the routes.
const app = new Elysia()
  .wrap(countHandlers)
  .onRequest(async ({ request }) => {
    if (request.headers.get('x-refused')) return new Response('no', { status: 403 })
    if (request.headers.get('x-hook-throws')) throw new Error('a hook')
  })
  .onError(({ code, set }) => { set.status = code === 'NOT_FOUND' ? 404 : 500; return 'refused' })
  .derive(({ headers }) => { if (headers['x-derive-throws']) throw new Error('a derive'); return {} })
  .get('/now', () => 'now')
  .get('/throws', () => { throw new Error('at once') })
  .get('/throws-later', async () => { await Bun.sleep(1); throw new Error('later') })
  .post('/sale', async () => { await held(); return 'booked' })
  .get('/id/:id', async ({ params }) => { await held(); return params.id })
  .get('/stream', () => new Response(new ReadableStream({
    async start(c) { c.enqueue(new TextEncoder().encode('first')); await held(); try { c.enqueue(new TextEncoder().encode('last')); c.close() } catch { /* its client went */ } },
  })))
  .ws('/ws', { message(ws, m) { ws.send(m as any) } })

let url: string
beforeAll(() => {
  app.listen({ port: 0, hostname: '127.0.0.1' })
  url = `http://127.0.0.1:${app.server!.port}`
})
afterAll(() => { free(); app.server?.stop(true) })

async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (cond()) return; await Bun.sleep(10) }
  throw new Error(`never: ${what}`)
}
/** A client on a socket of its own, which can go. */
const ask = (line: string) => new Promise<Socket>(r => {
  const c = connect(app.server!.port!, '127.0.0.1', () => { c.write(`${line} HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n`); r(c) })
  c.on('error', () => {})
  c.on('data', () => {})
})
const counts = () => ({ handlers: handlersInFlight(), pending: app.server!.pendingRequests })
/** What the stop waits for, its deadline at `waitMs`; how long it took. */
async function stopWaits(waitMs: number) {
  const began = performance.now()
  const left = await waitForWork({ server: app.server as any, waitMs, fiscal: () => 0, role: 'global' })
  return { left: left.requests, ms: performance.now() - began }
}

describe('the count of the handlers', () => {
  test('it comes back to zero however a request ends', async () => {
    for (const [path, headers, status] of [
      ['/now', {}, 200], ['/nowhere', {}, 404], ['/throws', {}, 500], ['/throws-later', {}, 500],
      ['/now', { 'x-refused': '1' }, 403], ['/now', { 'x-hook-throws': '1' }, 500], ['/now', { 'x-derive-throws': '1' }, 500],
    ] as const) {
      const r = await fetch(url + path, { headers })
      await r.text()
      expect({ path, headers, status: r.status, handlers: handlersInFlight() }).toEqual({ path, headers, status, handlers: 0 })
    }
  })

  test('a handler whose client goes is counted until it settles, which Bun\'s own count is not', async () => {
    for (const line of ['POST /sale', 'GET /id/7']) {
      const client = await ask(line)
      await until('it runs', () => waiting.length === 1)
      expect(counts()).toEqual({ handlers: 1, pending: 1 })
      client.destroy()
      await until('Bun forgot it', () => app.server!.pendingRequests === 0)
      expect(handlersInFlight()).toBe(1)
      free()
      await until('it settled', () => handlersInFlight() === 0)
    }
  })

  test('what the handler returns is handed on as it is, a throw too', async () => {
    const answer = Promise.resolve(1)
    expect(countHandlers(() => answer)()).toBe(answer)
    expect(countHandlers((a: number, b: number) => a + b)(1, 2)).toBe(3)
    expect(() => countHandlers(() => { throw new Error('as it is') })()).toThrow('as it is')
    let said: unknown
    await countHandlers(async () => { throw new Error('and later') })().catch(e => { said = e.message })
    expect(said).toBe('and later')
    await until('all settled', () => handlersInFlight() === 0)
  })

  test('one that never settles is no longer counted past the longest a request is given', () => {
    let end = () => {}
    void countHandlers(() => new Promise<void>(r => { end = r }))()
    const now = performance.now()
    expect(handlersInFlight(now + HANDLER_MAX_MS - 1000)).toBe(1)
    expect(handlersInFlight(now + HANDLER_MAX_MS)).toBe(0)
    expect(handlersInFlight(now)).toBe(0)
    end()
  })

  test('unified.ts counts around everything: the wrap is the first thing of the app it listens with', () => {
    const text = readFileSync(join(import.meta.dir, '../../../api/src/unified.ts'), 'utf8').replaceAll('\r\n', '\n')
    expect(text).toMatch(/\nconst app = new Elysia\(\)\n(?:  \/\/.*\n)*  \.wrap\(countHandlers\)\n/)
  })
})

describe('what the stop waits for', () => {
  test('a handler whose client has gone, until it settles', async () => {
    const client = await ask('POST /sale')
    await until('it runs', () => waiting.length === 1)
    client.destroy()
    await until('Bun forgot it', () => app.server!.pendingRequests === 0)
    setTimeout(free, 400)
    const { left, ms } = await stopWaits(5000)
    expect(left).toBe(0)
    expect(ms).toBeGreaterThan(300)
    expect(ms).toBeLessThan(3000)
  })

  test('and one that never settles, to the bound of any request and no longer', async () => {
    const client = await ask('POST /sale')
    await until('it runs', () => waiting.length === 1)
    client.destroy()
    const { left, ms } = await stopWaits(400)
    expect(left).toBe(1)
    expect(ms).toBeLessThan(2000)
    free()
    await until('it settled', () => handlersInFlight() === 0)
  })

  test('as before: an open WebSocket is not waited for, nor a stream whose client went; one still being read is', async () => {
    const ws = new WebSocket(`${url.replace('http', 'ws')}/ws`)
    await new Promise(r => { ws.onopen = r })
    expect((await stopWaits(5000)).ms).toBeLessThan(90)

    const reader = await ask('GET /stream')
    await until('it streams', () => waiting.length === 1)
    await until('its handler settled', () => handlersInFlight() === 0)
    expect(counts()).toEqual({ handlers: 0, pending: 1 })
    expect((await stopWaits(300)).left).toBe(1)

    reader.destroy()
    await until('Bun forgot it', () => app.server!.pendingRequests === 0)
    expect((await stopWaits(5000)).ms).toBeLessThan(90)
    ws.close()
    free()
  })
})
