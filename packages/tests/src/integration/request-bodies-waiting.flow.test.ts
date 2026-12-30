import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import { Elysia, t } from 'elysia'
import { config } from 'config'
import * as bodies from '../../../api/src/lib/request-bodies.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'

/**
 * #1758: a request that says no length (every one through an org's address, a print between the two pods) takes a place
 * for what it brings and not for the largest there may be, and one that waits its turn is given the time to. Over a real
 * socket, as `unified.ts` has it: what holds a request there is Bun's own server.
 */
const MIB = 1024 * 1024
const disk = { path: /^\/api\/disk\//, bytes: () => 140 * MIB }
let app: any, base = ''

function tokenOf(id: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const claims = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ id, orgId: 'o1', exp: Math.floor(Date.now() / 1000) + 600 })}`
  return `${claims}.${createHmac('sha256', config.jwt.secret).update(claims).digest('base64url')}`
}

beforeAll(() => {
  bodies.TO_DISK.push(disk)
  const works = async ({ headers, body }: any) => { await Bun.sleep(Number(headers['x-ms'] ?? 0)); return { got: body?.files?.size ?? (body === null ? 'null' : typeof body) } }
  app = new Elysia()
    .use(bodies.boundBodies)
    .onError(spaErrorHandler(null))
    .post('/api/org/:orgId/files/upload', works)
    .put('/api/org/:orgId/warehouse/product/:id', works, { body: t.Any() })
    .put('/api/org/:orgId/invoicing/contact/:id', works, { body: t.Any() })
    .post('/api/object', works, { body: t.Object({}) })
    // As the upload of a backup does: it reads its own form, and says of any failure that there was no file.
    .post('/api/own-form', async ({ request, headers, status, server }) => {
      server?.timeout(request, 200)
      try { const size = ((await request.formData()).get('files') as unknown as File).size; await Bun.sleep(Number(headers['x-ms'] ?? 0)); return { got: size } } catch { return status(400, { message: 'No file' }) }
    }, { parse: 'none' })
    // A stand-in for one that writes its file to the disk: it lets each piece go.
    .post('/api/disk/pieces', async ({ request, status }) => {
      let got = 0
      try { for await (const p of request.body as any) got += p.byteLength } catch { return status(400, { message: 'No file' }) }
      return { got, stated: !request.headers.has('transfer-encoding') }
    }, { parse: 'none' })
    .post('/api/disk/whole', async ({ request }) => ({ got: (await request.arrayBuffer()).byteLength }), { parse: 'none' })
    .listen({ hostname: '127.0.0.1', port: 0, websocket: bodies.boundedSockets, maxRequestBodySize: 200 * MIB } as any)
  base = `http://127.0.0.1:${app.server.port}`
})
afterAll(() => {
  bodies.TO_DISK.splice(bodies.TO_DISK.indexOf(disk), 1)
  return app?.stop(true)
})

/** The bytes in pieces, with no length; `every`: a pause between them. */
const pieces = (b: Uint8Array, every = 0) => { let i = 0; return new ReadableStream({ async pull(c) { if (i >= b.length) return c.close(); if (every) await Bun.sleep(every); c.enqueue(b.slice(i, i += 60_000)) } }) }
const formOf = async (mib: number) => {
  const f = new FormData()
  f.append('files', new File([new Uint8Array(mib * MIB)], 'a.pdf'))
  const r = new Request('http://x/', { method: 'POST', body: f })
  return { type: r.headers.get('content-type')!, bytes: new Uint8Array(await r.arrayBuffer()) }
}
interface How { who: string; ms?: number; length?: boolean; every?: number; method?: string }
async function sendBytes(path: string, bytes: Uint8Array, type: string, { who, ms = 0, length = false, every = 0, method = 'POST' }: How) {
  const t0 = Date.now()
  const res = await fetch(base + path, { method, body: length ? bytes : pieces(bytes, every), headers: { 'content-type': type, ...(who ? { authorization: `Bearer ${tokenOf(who)}` } : {}), 'x-ms': String(ms) } } as RequestInit).catch(e => e as Error)
  if (res instanceof Error) return { status: 0, body: { failed: (res as any).code ?? res.name } as any, ms: Date.now() - t0 }
  const text = await res.text()
  return { status: res.status, body: (() => { try { return JSON.parse(text) } catch { return text } })() as any, ms: Date.now() - t0 }
}
const upload = async (mib: number, how: How, path = '/api/org/1/files/upload') => { const f = await formOf(mib); return sendBytes(path, f.bytes, f.type, how) }
const save = (path: string, how: How, text = '{"a":1}') => sendBytes(path, Buffer.from(text), 'application/json', { method: 'PUT', ...how })

describe('a request that says no length', () => {
  it('holds up nobody for more than it brings: a small file, a colleague\'s save, a third one of its own', async () => {
    const slow = upload(0.1, { who: 'a1', ms: 3000 })
    await Bun.sleep(200)
    const said = await Promise.all([
      upload(0.1, { who: 'a1' }), upload(2, { who: 'a1' }), upload(0.1, { who: 'a1' }),
      save('/api/org/1/warehouse/product/7', { who: 'a2' }), save('/api/org/1/invoicing/contact/7', { who: 'a2' }),
    ])
    for (const s of said) expect([s.status, s.ms < 2000]).toEqual([200, true])
    expect((await slow).status).toBe(200)
  })

  it('many small ones run at once', async () => {
    const said = await Promise.all(Array.from({ length: 30 }, (_, i) => save('/api/org/1/invoicing/contact/7', { who: `b${i % 7}`, ms: 1500 })))
    expect(said.map(s => s.status)).toEqual(Array(30).fill(200))
    expect(Math.max(...said.map(s => s.ms))).toBeLessThan(3000)
  })

  it('that comes slowly holds up nobody either', async () => {
    const slow = upload(2, { who: 'c1', every: 60 }).then(s => ({ ...s, at: Date.now() }))
    await Bun.sleep(200)
    const other = await save('/api/org/1/warehouse/product/7', { who: 'c2' }, JSON.stringify({ a: 'x'.repeat(3 * MIB) }))
    const at = Date.now()
    const last = await slow
    expect([other.status, last.body.got, at < last.at]).toEqual([200, 2 * MIB, true])
  })

  it('takes a place for all it brought: the next large one waits for it', async () => {
    const first = upload(100, { who: 'd1', ms: 1200 })
    await Bun.sleep(500)
    const next = await upload(40, { who: 'd2' })
    expect(next.status).toBe(200)
    expect(next.ms).toBeGreaterThan(500)
    expect((await first).status).toBe(200)
  }, 30_000)

  it('five large ones at once, of one person and of five, all end: none waits for another that waits for it', async () => {
    for (const who of [() => 'e', (i: number) => `e${i}`]) {
      const said = await Promise.all(Array.from({ length: 5 }, (_, i) => upload(60, { who: who(i) })))
      expect(said.map(s => [s.status, s.body.got])).toEqual(Array(5).fill([200, 60 * MIB]))
    }
    // And every place came back: a whole share is there at once.
    const all = await upload(120, { who: 'e9', length: true })
    expect([all.status, all.ms < 3000]).toEqual([200, true])
  }, 60_000)

  it('whose sender leaves in the middle leaves nothing held', async () => {
    const f = await formOf(100)
    for (const path of ['/api/org/1/files/upload', '/api/own-form']) {
      for (let i = 0; i < 3; i++) {
        const gone = new AbortController()
        const sent = fetch(base + path, { method: 'POST', signal: gone.signal, body: pieces(f.bytes, 1), headers: { 'content-type': f.type, authorization: `Bearer ${tokenOf('i1')}` } } as RequestInit).catch(e => e.name)
        await Bun.sleep(150)
        gone.abort()
        expect(await sent).toBe('AbortError')
      }
    }
    await Bun.sleep(200)
    const all = await upload(120, { who: 'i2', length: true })
    expect([all.status, all.ms < 3000]).toEqual([200, true])
  }, 30_000)

  it('is refused past the most there may be, and says so also where its route reads the form itself', async () => {
    const r = await save('/api/org/1/invoicing/contact/7', { who: 'f1' }, JSON.stringify('x'.repeat(bodies.SIGNED.bytes)))
    expect([r.status, r.body.code]).toEqual([413, 'body_too_large'])
    const long = await sendBytes('/api/own-form', new Uint8Array(300 * 1024), 'multipart/form-data; boundary=b', { who: '' })
    expect([long.status, long.body.code]).toEqual([413, 'body_too_large'])
    expect((await upload(1, { who: 'f1' }, '/api/own-form')).body).toEqual({ got: MIB })
  })

  it('and brings nothing is what it was: no body', async () => {
    const none = { who: 'g1' }
    expect((await save('/api/org/1/invoicing/contact/7', none, '')).body).toEqual({ got: 'null' })
    expect((await sendBytes('/api/object', new Uint8Array(), 'application/json', none)).status).toBe(200)
  })
})

describe('a route that writes its file to the disk', () => {
  const file = 'application/octet-stream'

  it('takes a small place for as long as its sender needs, with a length and without', async () => {
    const all = new Uint8Array(127 * MIB)
    for (const length of [true, false]) {
      // Slow at first: what is stated is known, what has come is little. Then most of it, held up by its sender.
      const gate = Promise.withResolvers<void>()
      let at = 0
      const body = new ReadableStream({ async pull(c) { if (at >= all.length) return c.close(); if (at > 100 * MIB) await gate.promise; c.enqueue(all.subarray(at, at += MIB)) } })
      const slow = fetch(`${base}/api/disk/pieces`, { method: 'POST', body, headers: { 'content-type': file, authorization: `Bearer ${tokenOf('k1')}`, ...(length ? { 'content-length': String(all.length) } : {}) } } as RequestInit).then(r => r.json())
      await Bun.sleep(700)
      const others = await Promise.all([upload(60, { who: 'k2', length: true }), upload(60, { who: 'k3' }), upload(1, { who: 'k1' })])
      expect(others.map(s => [s.status, s.ms < 2500])).toEqual(Array(3).fill([200, true]))
      gate.resolve()
      expect(await slow).toEqual({ got: all.length, stated: length })
    }
  }, 30_000)

  it('has its own limit in force, with a length and without; a stranger has a stranger\'s', async () => {
    const over = new Uint8Array(141 * MIB)
    expect((await sendBytes('/api/disk/pieces', over.subarray(0, 135 * MIB), file, { who: 'k4' })).status).toBe(200)
    for (const length of [true, false]) {
      const r = await sendBytes('/api/disk/pieces', over, file, { who: 'k4', length })
      expect([r.status, r.body.code]).toEqual([413, 'body_too_large'])
      expect((await sendBytes('/api/disk/pieces', over.subarray(0, MIB), file, { who: '', length })).status).toBe(413)
    }
  }, 30_000)

  it('is not listed by mistake: one that takes its file whole fails there', async () => {
    for (const length of [true, false]) expect((await sendBytes('/api/disk/whole', new Uint8Array(MIB), file, { who: 'k5', length })).status).toBe(500)
  })
})

describe('a place taken as a body comes', () => {
  const settled = async (p: Promise<unknown>) => { let is = false; void p.then(() => { is = true }, () => { is = true }); await Bun.sleep(5); return is }

  it('is what has come, and all of it comes back', async () => {
    const share = new bodies.Share(100, 1000)
    const a = share.asItComes('a')
    await a.upTo(10); await a.upTo(30); await a.upTo(20)
    const rest = await share.take(70, 'b')
    expect(await settled(share.take(1, 'c').then(back => back()))).toBe(false)
    a.back(); a.back()
    await settled(Promise.resolve())
    ;(await share.take(30, 'd'))()
    rest()
    expect(await settled(share.take(100, 'e').then(back => back()))).toBe(true)
  })

  it('stands in line for its first part, and not for what it grows by', async () => {
    const share = new bodies.Share(100, 1000)
    const a = share.asItComes('a')
    await a.upTo(20)
    const large = share.take(90, 'b')
    const next = share.asItComes('c')
    expect(await settled(next.upTo(10))).toBe(false)
    expect(await settled(a.upTo(50))).toBe(true)
    a.back()
    ;(await large)()
    next.back()
  })

  it('of two that wait for each other one goes on, then the other: never a third past the end', async () => {
    const share = new bodies.Share(100, 1000)
    const [a, b, c] = ['a', 'b', 'c'].map(who => share.asItComes(who)) as [any, any, any]
    await a.upTo(40); await b.upTo(40); await c.upTo(20)
    expect(await settled(a.upTo(90))).toBe(true)
    const waits = [b.upTo(60), c.upTo(30)]
    expect(await Promise.all(waits.map(settled))).toEqual([false, false])
    a.back()
    expect(await Promise.all(waits.map(settled))).toEqual([true, true])
    const more = c.upTo(100)
    b.back(); await more; c.back()
    expect(await settled(share.take(100, 'd').then(back => back()))).toBe(true)
  })

  it('that waited too long is refused, and one whose request ended while it waited holds nothing', async () => {
    const share = new bodies.Share(100, 60)
    const a = share.asItComes('a'), b = share.asItComes('b'), c = share.asItComes('c')
    await a.upTo(50); await b.upTo(40); await a.upTo(80)
    expect(await b.upTo(60).then(() => null, e => e.code)).toBe('server_busy')
    b.back()
    await c.upTo(20)
    const late = c.upTo(50)
    c.back()
    a.back()
    await late
    expect(await settled(share.take(100, 'd').then(back => back()))).toBe(true)
    // And the place past the end is free for the next one.
    const d = share.asItComes('d'), e = share.asItComes('e')
    await d.upTo(50); await e.upTo(50)
    expect(await settled(d.upTo(90))).toBe(true)
  })
})

describe('a request that waits its turn', () => {
  // Bun cuts a request with no answer after 30 s. 32 s of wait, for all three at once.
  it('for longer than 30 s is not cut: a file with a length and without one, and a document', async () => {
    const holds = upload(110, { who: 'h1', ms: 33_000 }, '/api/own-form')
    await Bun.sleep(1500)
    const waits = [
      upload(40, { who: 'h2', length: true }), upload(40, { who: 'h3' }), upload(20, { who: 'h4' }, '/api/own-form'),
      save('/api/org/1/warehouse/product/7', { who: 'h5' }, JSON.stringify({ a: 'x'.repeat(40 * MIB) })),
    ]
    const said = await Promise.all(waits)
    expect(said.map(s => s.status)).toEqual([200, 200, 200, 200])
    expect(Math.min(...said.slice(0, 2).map(s => s.ms))).toBeGreaterThan(30_500)
    expect((await holds).status).toBe(200)
  }, 90_000)
})
