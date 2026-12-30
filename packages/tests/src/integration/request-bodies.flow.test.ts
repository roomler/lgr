import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { heapStats } from 'bun:jsc'
import { Elysia, t } from 'elysia'
import { config } from 'config'
import { ANONYMOUS, boundBodies, boundedSockets, IMPORTS, LISTS, Share, SIGNED } from '../../../api/src/lib/request-bodies.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'

/**
 * A request's body is bounded before it is read as JSON: by its size, by what it takes once parsed, and with all the
 * others at that moment. Over a real socket, through the framework as `unified.ts` has it: the framework parses a body
 * before a route asks who sent it, so what a route refuses is too late.
 */
const digits = (n: number) => `[${'{"999":0},'.repeat(n)}{}]`
let app: any, base = '', token = '', reached: string[] = [], messages: unknown[] = []

/** A session of this account. */
function tokenOf(id: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const claims = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ id, orgId: 'o1', exp: Math.floor(Date.now() / 1000) + 600 })}`
  return `${claims}.${createHmac('sha256', config.jwt.secret).update(claims).digest('base64url')}`
}

beforeAll(async () => {
  token = tokenOf('u1')
  const saw = (what: string) => (c: any) => { reached.push(what); return { got: typeof c.body } }
  app = new Elysia()
    .use(boundBodies)
    .onError(spaErrorHandler(null))
    .post('/api/auth/login', saw('login'), { body: t.Object({ email: t.String() }) })
    .post('/api/optional', saw('optional'), { body: t.Optional(t.Any()) })
    .post('/api/org/:orgId/invoicing/contact', saw('contact'))
    .post('/api/org/:orgId/doc-import/commit', saw('list'))
    .post('/api/node/v1/relay/mail', saw('mail'))
    .post('/api/org/:orgId/accounting/import/journal', saw('import'))
    .post('/api/own', async ({ request }) => { reached.push('own'); return { got: typeof await request.json() } }, { parse: 'none' })
    .post('/api/form', async ({ request }) => { const f = await request.formData(); reached.push('form'); return { got: [...f.keys()].length } }, { parse: 'none' })
    .post('/api/form-parsed', saw('form-parsed'), { body: t.Any() })
    .post('/api/works', async () => { await Bun.sleep(60); return { done: true } }, { body: t.Any() })
    .post('/api/unread', saw('unread'), { parse: 'none' })
    .post('/api/text', async ({ request }) => ({ got: (await request.text()).length }), { parse: 'none' })
    .post('/api/stream', async ({ request }) => { let n = 0; for await (const p of request.body as any) n += p.byteLength; return { got: n } }, { parse: 'none' })
    .ws('/ws', { message(ws, m) { messages.push(m); ws.send('ok') } })
    .listen({ hostname: '127.0.0.1', port: 0, websocket: boundedSockets } as any)
  base = `127.0.0.1:${app.server.port}`
})
afterAll(() => app?.stop(true))

async function send(path: string, body: any, { signed = false, type = 'application/json' as string | null, headers = {} as Record<string, string> } = {}) {
  reached = []
  const res = await fetch(`http://${base}${path}`, {
    method: 'POST', body, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    headers: { ...(type ? { 'content-type': type } : {}), ...(signed ? { authorization: `Bearer ${token}` } : {}), ...headers },
  } as RequestInit)
  const text = await res.text()
  return { status: res.status, body: (() => { try { return JSON.parse(text) } catch { return text } })() as any }
}
const chunks = (text: string) => { const b = new TextEncoder().encode(text); let i = 0; return new ReadableStream({ pull(c) { if (i >= b.length) c.close(); else c.enqueue(b.slice(i, i += 40_000)) } }) }

describe('a body is bounded before it is parsed', () => {
  it('passes what people send', async () => {
    expect(await send('/api/auth/login', '{"email":"a@b.c"}')).toEqual({ status: 200, body: { got: 'object' } })
    const lines = JSON.stringify({ lines: Array.from({ length: 5000 }, (_, i) => ({ description: `Болт M8x${i}`, quantity: 1, unitPrice: 1.25, tags: [], customFields: {} })) })
    expect(lines.length).toBeGreaterThan(ANONYMOUS.bytes)
    expect((await send('/api/org/1/invoicing/contact', lines, { signed: true })).status).toBe(200)
    expect((await send('/api/org/1/invoicing/contact', lines, { signed: true, type: null, headers: { 'content-type': 'application/json; charset=utf-8' } })).status).toBe(200)
  })

  it('refuses a small text that takes a lot, with words, and no route sees it', async () => {
    for (const path of ['/api/auth/login', '/api/optional', '/api/own']) {
      const r = await send(path, digits(3000))
      expect([path, r.status, r.body.code]).toEqual([path, 422, 'body_too_complex'])
      expect(r.body.message).toContain('smaller parts')
      expect(reached).toEqual([])
    }
  })

  it('refuses it however it is sent: in chunks, escaped, under another type, in a form\'s field', async () => {
    expect((await send('/api/optional', chunks(digits(3000)))).status).toBe(422)
    expect((await send('/api/optional', `[${'{"\\u00399\\u0039":0},'.repeat(3000)}{}]`)).status).toBe(422)
    expect((await send('/api/optional', digits(3000), { type: 'application/jazz' })).status).toBe(422)
    expect((await send('/api/own', digits(3000), { type: 'text/plain' })).status).toBe(422)
    for (const [name, value] of [['x', digits(3000)], ['x', ` ${digits(3000)}`], ['a[999]'.repeat(1200), 'v']]) {
      const form = new FormData()
      form.append(name!, value!)
      for (const path of ['/api/form', '/api/form-parsed']) {
        const r = await send(path, form, { type: null })
        expect([path, r.status, r.body.code]).toEqual([path, 422, 'body_too_complex'])
        expect(reached).toEqual([])
      }
    }
  })

  it('refuses a form of more parts than an upload has', async () => {
    const part = '--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n\r\n'
    expect((await send('/api/form', `${part.repeat(5100)}--b--`, { signed: true, type: 'multipart/form-data; boundary=b' })).status).toBe(422)
    expect((await send('/api/form', `${part.repeat(500)}--b--`, { signed: true, type: 'multipart/form-data; boundary=b' })).body.got).toBe(500)
  })

  it('holds a request with no signed token to little, and one with a token that is no longer good to a sign-in', async () => {
    const text = JSON.stringify('x'.repeat(ANONYMOUS.bytes))
    expect((await send('/api/optional', text)).status).toBe(413)
    expect((await send('/api/optional', chunks(text))).status).toBe(413)
    expect((await send('/api/optional', text, { headers: { authorization: 'Bearer a.b.c' } })).status).toBe(401)
    // Through an organisation's address no length is said (#1765): a document, and a form its route reads.
    const form = { type: 'multipart/form-data; boundary=b', headers: { authorization: 'Bearer a.b.c' } }
    const file = `--b\r\ncontent-disposition: form-data; name="files"; filename="a.pdf"\r\n\r\n${text}\r\n--b--`
    for (const said of [await send('/api/optional', chunks(text), { headers: { authorization: 'Bearer a.b.c' } }), await send('/api/form', chunks(file), form), await send('/api/form-parsed', chunks(file), form)]) {
      expect([said.status, said.body.code]).toEqual([401, 'unauthenticated'])
    }
    expect((await send('/api/form', chunks(file), { type: form.type })).status).toBe(413)
    expect((await send('/api/optional', text, { signed: true })).status).toBe(200)
    expect((await send('/api/optional', text, { headers: { cookie: `x=1; __Host-auth=${token}` } })).status).toBe(200)
  })

  it('answers one that sends in chunks and never ends, once it has sent too much', async () => {
    const endless = new ReadableStream({ start(c) { for (let i = 0; i < 30; i++) c.enqueue(new Uint8Array(10_000).fill(32)) } })
    const said = await Promise.race([send('/api/optional', endless), Bun.sleep(5000).then(() => ({ status: 'no answer' }))])
    expect(said.status).toBe(413)
  })

  it('gives the routes that take a whole list more, and no other', async () => {
    const text = JSON.stringify('x'.repeat(SIGNED.bytes))
    expect((await send('/api/org/1/invoicing/contact', text, { signed: true })).body.code).toBe('body_too_large')
    expect((await send('/api/org/1/doc-import/commit', text, { signed: true })).status).toBe(200)
    expect((await send('/api/org/1/doc-import/commit', text)).status).toBe(413)
  })

  it('counts the objects, of which a route makes a row each', async () => {
    const rows = (n: number) => `[${'{},'.repeat(n - 2)}{}]`
    for (const [path, signed, most] of [['/api/optional', false, ANONYMOUS.objects], ['/api/org/1/invoicing/contact', true, SIGNED.objects], ['/api/node/v1/relay/mail', true, LISTS.objects], ['/api/org/1/accounting/import/journal', true, IMPORTS.objects]] as const) {
      expect([path, (await send(path, rows(most), { signed })).status]).toEqual([path, 200])
      expect([path, (await send(path, rows(most + 1), { signed })).status]).toEqual([path, 422])
    }
  })

  it('takes a mail with 8 MB of files from a shop\'s server', async () => {
    const mail = JSON.stringify({ html: 'x'.repeat(1024 * 1024), attachments: [{ filename: 'a.pdf', content: Buffer.alloc(8 * 1024 * 1024).toString('base64') }] })
    expect(mail.length).toBeGreaterThan(SIGNED.bytes)
    expect((await send('/api/node/v1/relay/mail', mail, { signed: true })).status).toBe(200)
  })

  it('leaves a body to be read as text, as a stream and as a file', async () => {
    expect((await send('/api/text', '{"a":1}')).body.got).toBe(7)
    expect((await send('/api/stream', '{"a":1}')).body.got).toBe(7)
    expect((await send('/api/stream', new Uint8Array(3_000_000), { signed: true, type: 'application/octet-stream' })).body.got).toBe(3_000_000)
    const form = new FormData()
    form.append('file', new File([new Uint8Array(3_000_000)], 'a.pdf'))
    form.append('options', '{"a":1}')
    expect((await send('/api/form', form, { signed: true, type: null })).body.got).toBe(2)
    expect((await send('/api/optional', '{"a":')).status).toBe(200) // as before: a route with an optional body gets none
    expect((await send('/api/auth/login', '{"a":')).status).toBe(400)
  })

  it('is asked of a request made inside the process too, which says no length', async () => {
    const r = await app.handle(new Request('http://localhost/api/optional', { method: 'POST', headers: { 'content-type': 'application/json' }, body: digits(3000) }))
    expect(r.status).toBe(422)
    expect((await app.handle(new Request('http://localhost/api/optional', { method: 'POST' }))).status).toBe(200)
  })
})

describe('nothing of a request is kept once it is answered', () => {
  /** The buffers this process holds after a collection: a body is one, whoever keeps it. */
  async function buffers(): Promise<number> {
    for (let i = 0; i < 3; i++) { Bun.gc(true); await Bun.sleep(20) }
    const n = heapStats().objectTypeCounts
    return (n.ArrayBuffer ?? 0) + (n.Uint8Array ?? 0) + (n.Buffer ?? 0)
  }
  const words = JSON.stringify({ text: 'x'.repeat(200_000) })
  const form = () => { const f = new FormData(); f.append('file', new File([words], 'a.txt')); return f }
  const ways: Array<[string, () => Promise<unknown>]> = [
    ['read and passed on', () => send('/api/optional', words, { signed: true })],
    ['without a token', () => send('/api/optional', words)],
    ['in chunks', () => send('/api/optional', chunks(words), { signed: true })],
    ['refused for what it takes', () => send('/api/optional', digits(20_000))],
    ['refused in chunks', () => send('/api/optional', chunks(words + words))],
    ['a form', () => send('/api/form', form(), { signed: true, type: null })],
    ['a file its route never reads', () => send('/api/unread', words, { signed: true, type: 'application/octet-stream' })],
    ['a file in chunks its route never reads', () => send('/api/unread', chunks(words), { signed: true, type: 'application/octet-stream' })],
  ]
  for (const [name, one] of ways) {
    it(`${name}: many in a row leave no body behind`, async () => {
      await one()
      const before = await buffers()
      for (let i = 0; i < 60; i++) await one()
      expect(await buffers() - before).toBeLessThan(20)
    })
  }

  it('one that does not arrive in time is given up', async () => {
    const { readAll } = await import('../../../api/src/lib/request-bodies.js')
    const never = new Request('http://localhost/', { method: 'POST', body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)) } }) })
    const said = await readAll(never, null, 1000, 50).then(() => null, e => e)
    expect([said.status, said.code]).toEqual([408, 'body_too_slow'])
  })
})

describe('a socket\'s message is bounded before it is parsed', () => {
  const talk = (message: string | Uint8Array) => new Promise<string>((done) => {
    messages = []
    const ws = new WebSocket(`ws://${base}/ws`)
    ws.onopen = () => ws.send(message)
    ws.onmessage = () => { ws.close(); done('taken') }
    ws.onclose = e => done(`closed ${e.code}`)
  })
  it('takes what a till and a server send, as text and as bytes', async () => {
    expect(await talk('{"type":"ping"}')).toBe('taken')
    expect(messages).toEqual([{ type: 'ping' }])
    expect(await talk(new TextEncoder().encode('{"type":"ping"}'))).toBe('taken')
    expect(await talk(new Uint8Array(3_000_000).fill(200))).toBe('taken')
  })
  it('closes a socket on one that takes a lot, as text and as bytes', async () => {
    expect(await talk(digits(5000))).toBe('closed 1009')
    expect(await talk(new TextEncoder().encode(` ${digits(5000)}`))).toBe('closed 1009')
    expect(messages).toEqual([])
  })
})

describe('all requests together', () => {
  it('go in their turn, and nobody\'s requests fill the share while another asks', async () => {
    const share = new Share(100, 1000)
    const order: string[] = []
    const take = (bytes: number, who: string, name: string) => share.take(bytes, who).then((back) => { order.push(name); return back })
    const a1 = await take(40, 'a', 'a1')
    const a2 = take(40, 'a', 'a2')
    const b1 = await take(40, 'b', 'b1')
    expect(order).toEqual(['a1', 'b1'])
    a1()
    const back = await a2
    expect(order).toEqual(['a1', 'b1', 'a2'])
    back(); b1(); b1()
    const all = await share.take(500, 'c')
    let late = false
    const next = share.take(10, 'a').then((b) => { late = true; b() })
    await Bun.sleep(20)
    expect(late).toBe(false)
    all()
    await next
  })
  /** Sends one body over and over from one account, so many at a time, until it is told to stop. */
  function flood(body: string, as: string, width: number): () => Promise<void> {
    let on = true
    const all = Array.from({ length: width }, async () => {
      while (on) await fetch(`http://${base}/api/works`, { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` } }).then(r => r.text())
    })
    return async () => { on = false; await Promise.all(all) }
  }
  const invoice = (lines: number) => JSON.stringify({ lines: Array.from({ length: lines }, (_, i) => ({ description: `Болт M8x${i}`, quantity: 1, unitPrice: 1.25, priceExplanation: Array.from({ length: 5 }, () => ({ type: 'tier', price: 1.25 })) })) })

  it('a shop\'s invoices and sales go through beside one account that sends large ones without end', async () => {
    const stop = flood(`[${'{},'.repeat(SIGNED.objects - 2)}{}]`, tokenOf('m1'), 6)
    try {
      await Bun.sleep(100)
      for (const lines of [200, 400, 2000]) {
        const said = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(`http://${base}/api/works`, { method: 'POST', body: invoice(lines), headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenOf(`clerk${i}`)}` } }).then(r => r.status)))
        expect([lines, said]).toEqual([lines, Array(6).fill(200)])
      }
    } finally { await stop() }
  }, 60_000)

  it('nobody is held up by a collection: none in one stretch, and none for what is not large', async () => {
    await Bun.sleep(100) // what the test before this one left to be collected
    const gc = spyOn(Bun, 'gc')
    try {
      for (let i = 0; i < 20; i++) await send('/api/works', `[${'{},'.repeat(5000)}{}]`, { signed: true })
      expect(gc.mock.calls).toEqual([])
      for (let i = 0; i < 12; i++) await send('/api/works', `[${'{},'.repeat(50_000)}{}]`, { signed: true })
      await Bun.sleep(20)
      expect(gc.mock.calls).toEqual(Array(12).fill([false]))
    } finally { gc.mockRestore() }
  })

  it('who has much waiting is refused, and not the next one; the whole line has a far end', async () => {
    const share = new Share(100, 5000)
    const all = await share.take(100, 'a')
    const refused = (bytes: number, who: string) => share.take(bytes, who).then(() => null, e => e.code)
    const waits = [share.take(80, 'b')]
    expect(await refused(30, 'b')).toBe('server_busy')
    // One may always wait, however large; four shares in all.
    for (const who of ['c', 'd', 'e']) waits.push(share.take(100, who))
    expect(await refused(60, 'f')).toBe('server_busy')
    waits.push(share.take(20, 'f'))
    all()
    for (const w of waits) void w.then(back => back())
    await Promise.all(waits)
    // The line is empty again: one larger than four shares may wait in it.
    const again = await share.take(100, 'a')
    const large = share.take(1000, 'b')
    again()
    ;(await large)()
    ;(await share.take(100, 'c'))()
  })
  it('say so to one that has waited too long, and let the next one in', async () => {
    const share = new Share(100, 30)
    const all = await share.take(100, 'a')
    const said = await share.take(10, 'b').then(() => null, e => e)
    expect([said.status, said.code]).toEqual([503, 'server_busy'])
    all()
    ;(await share.take(100, 'b'))()
  })
})

it('the server has both around everything it answers', () => {
  const source = readFileSync(join(import.meta.dir, '../../../api/src/unified.ts'), 'utf8').replaceAll('\r', '')
  expect(source).toMatch(/\.wrap\(countHandlers\)[^.]*\n(?:\s*\/\/.*\n)*\s*\.use\(boundBodies\)/)
  expect(source).toMatch(/app\.listen\(\{[^}]*websocket: boundedSockets/)
})
