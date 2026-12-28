import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { createApiApp } from '../../../api/src/api'
import { REQUEST_BODY_MAX, bodyLimit, serverBodyMax } from '../../../api/src/lib/body-limit'
import { receiveFormFile } from '../../../api/src/lib/form-file'
import { LONG_REQUEST_SECONDS } from '../../../api/src/lib/long-request'
import { spaErrorHandler } from '../../../api/src/spa-fallback'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { uploadStagingDir } from 'services/biz/backup/backup-restore.service'
import { BackupRun } from 'db/models'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'

/**
 * #1729: the backup screen's upload takes what `BACKUP_RESTORE_MAX_UPLOAD_BYTES` allows, and no other request more than it
 * always could. On a real listener, set up as `unified.ts` sets its own up: the limit is Bun's, the reading Elysia's.
 *
 * The bytes go out of one piece of 1 MiB over a raw socket, so the one body of 140 MiB costs under a second and its place on
 * the disk, and no memory. ⚠ An answer in the middle of a body reaches only a sender that is not pushing (the bytes still
 * coming reset the connection), so a body that is to pass a limit passes it by its last byte.
 */

const MiB = 1024 * 1024
const PIECE = Buffer.alloc(MiB, 'lgr')
let TMP = ''
let app: Elysia
let small: Elysia
let orgId = ''
let admin = ''
let member = ''
const SYS_ADMINS_WERE = config.backup.sysAdmins
const MAX_WAS = config.backup.restoreMaxUploadBytes
const UPLOADS_WERE = config.upload.dir

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const tokenFor = (user: any) => (signer as any).decorator.jwt.sign({ id: String(user._id), orgId, email: user.email, username: 'u' })

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-upload-limit-'))
  config.upload.dir = TMP
  const org = await createTestOrg({ slug: 'upload-limit', settings: { timezone: 'Europe/Sofia' } } as any)
  orgId = String(org._id)
  admin = await tokenFor(await createTestUser(org._id as any, { email: 'ops@upload.test', role: 'admin' } as any))
  member = await tokenFor(await createTestUser(org._id as any, { email: 'member@upload.test', role: 'member' } as any))
  config.backup.sysAdmins = ['ops@upload.test']
  const listen = (max?: number) => new Elysia().onRequest(bodyLimit(max)).onError(spaErrorHandler(null)).use(createApiApp())
    .post('/api/echo', ({ body }) => ({ got: JSON.stringify(body).length }))
    .post('/api/raw', async ({ request }) => ({ got: (await request.arrayBuffer()).byteLength }), { parse: 'none' })
    .listen({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: serverBodyMax() })
  app = listen() as any
  small = listen(2 * MiB) as any
}, 60_000)

afterAll(async () => {
  await app?.stop(true)
  await small?.stop(true)
  config.backup.sysAdmins = SYS_ADMINS_WERE
  config.upload.dir = UPLOADS_WERE
  if (TMP) rmSync(TMP, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)

beforeEach(() => { config.backup.restoreMaxUploadBytes = MAX_WAS })

const FORM = { type: 'multipart/form-data; boundary=xXx', head: '--xXx\r\nContent-Disposition: form-data; name="file"; filename="b.zst"\r\nContent-Type: application/octet-stream\r\n\r\n', tail: '\r\n--xXx--\r\n' }

/** One request of `mib` MiB between a head and a tail: the answer, and how much of it had gone when that came. `cut` hangs up after so many. */
async function send(server: Elysia, path: string, mib: number, opts: { token?: string; chunked?: boolean; cut?: number; form?: typeof FORM; host?: string; type?: string } = {}) {
  const { head, tail, type } = opts.form ?? { head: '', tail: '', type: opts.type ?? 'application/octet-stream' }
  const socket = connect(server.server!.port!, '127.0.0.1')
  let answer = ''
  let sent = 0
  let sentThen = -1
  const over = new Promise<void>(done => {
    socket.on('data', d => { answer += d.toString('utf8'); if (sentThen < 0) sentThen = sent })
    socket.on('close', () => done())
    socket.on('error', () => done())
  })
  await new Promise<void>(done => socket.once('connect', () => done()))
  const put = (b: Buffer | string, last = '') => {
    const bytes = typeof b === 'string' ? Buffer.from(b) : b
    const out = opts.chunked ? Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from(`\r\n${last}`)]) : bytes
    return socket.write(out) ? undefined : Promise.race([new Promise<void>(done => socket.once('drain', () => done())), over])
  }
  socket.write([
    `POST ${path} HTTP/1.1`, `Host: ${opts.host ?? 'localhost'}`, 'Connection: close', `Content-Type: ${type}`,
    ...(opts.token ? [`Authorization: Bearer ${opts.token}`] : []),
    opts.chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${head.length + mib * MiB + tail.length}`, '', '',
  ].join('\r\n'))
  if (head) await put(head)
  // A breath, as a network takes one: a server that answers from the head alone is heard before the pipe is full.
  await Bun.sleep(50)
  for (; sent < mib && !socket.destroyed && sentThen < 0; sent++) {
    if (sent === opts.cut) { socket.destroy(); break }
    await put(PIECE)
  }
  if (sent === mib && sentThen < 0 && !socket.destroyed) {
    // The end of a chunked body goes with its last bytes, or it may find the connection answered and closed.
    if (tail) await put(tail, '0\r\n\r\n')
    else if (opts.chunked) socket.write('0\r\n\r\n')
  }
  await Promise.race([over, Bun.sleep(20_000)])
  socket.destroy()
  const status = Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1] ?? 0)
  const text = answer.slice(answer.indexOf('\r\n\r\n') + 4)
  return { status, text, sent, json: (() => { try { return JSON.parse(/\{.*\}/s.exec(text)![0]) } catch { return null } })() }
}

const upload = () => `/api/org/${orgId}/backup/upload`
const staged = () => (existsSync(uploadStagingDir(orgId)) ? readdirSync(uploadStagingDir(orgId)) : [])
const shaOf = async (path: string) => { const h = createHash('sha256'); for await (const c of createReadStream(path)) h.update(c); return h.digest('hex') }

describe('the upload of a bundle (#1729)', () => {
  it('takes one over 128 MiB, onto the disk and not into memory', async () => {
    const mib = 140
    expect(mib * MiB).toBeGreaterThan(REQUEST_BODY_MAX)
    // The process's memory says little here (the sender is in it): what holds a body whole is asked for by nobody.
    const whole = (['formData', 'arrayBuffer', 'blob', 'bytes', 'text', 'json'] as const).map(read => spyOn(Request.prototype, read as any))
    const res = await send(app, upload(), mib, { token: admin, form: FORM })
    expect(whole.map(w => w.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0])
    for (const w of whole) w.mockRestore()
    expect([res.status, res.json?.bytes, res.json?.filename]).toEqual([200, mib * MiB, 'b.zst'])
    const path = join(uploadStagingDir(orgId), res.json.path.split(/[\\/]/).pop())
    const sha = createHash('sha256')
    for (let i = 0; i < mib; i++) sha.update(PIECE)
    expect(await shaOf(path)).toBe(sha.digest('hex'))
    rmSync(path)
    expect(staged()).toEqual([])
  }, 60_000)

  it('reads nothing of it for someone with no session, or no right to restore', async () => {
    for (const [token, status] of [[undefined, 401], [member, 403]] as const) {
      const res = await send(app, upload(), 900, { token, form: FORM })
      expect(res.status).toBe(status)
      expect(res.sent).toBeLessThan(16)
    }
    expect(staged()).toEqual([])
  }, 60_000)

  it('says in words that one is over the limit: from its length before it is read, or where it passes the limit', async () => {
    config.backup.restoreMaxUploadBytes = 3 * MiB
    const said = await send(app, upload(), 200, { token: admin, form: FORM })
    expect([said.status, said.json]).toEqual([413, { code: 'backup_upload_too_large', message: 'That bundle is larger than this server accepts', detail: 'the limit is 3 MB', maxBytes: 3 * MiB }])
    expect(said.sent).toBeLessThan(16)
    const passed = await send(app, upload(), 3, { token: admin, form: { ...FORM, tail: `.${FORM.tail}` }, chunked: true })
    expect([passed.status, passed.json?.code]).toEqual([413, 'backup_upload_too_large'])
    expect((await send(app, upload(), 3, { token: admin, form: FORM, chunked: true })).status).toBe(200)
    expect(staged()).toHaveLength(1)
    for (const f of staged()) rmSync(join(uploadStagingDir(orgId), f))
  }, 60_000)

  it('asks a stated length before it takes the first byte', async () => {
    let asked = 0
    const body = new ReadableStream({ pull(c) { asked++; c.enqueue(PIECE); if (asked === 4) c.close() } }, { highWaterMark: 0 })
    const headers = { 'content-type': FORM.type, 'content-length': String(4 * MiB) }
    const path = join(TMP, 'never')
    const refused = await receiveFormFile(new Request('http://x/', { method: 'POST', headers, body }), path, 3 * MiB).then(() => null, e => e)
    expect([refused?.name, asked, existsSync(path)]).toEqual(['BodyTooLargeError', 0, false])
  })

  it('is the file byte for byte however the form comes in pieces, with what looks like its end inside it', async () => {
    const bytes = Buffer.concat([Buffer.from('\r\n--xX\r\n--xXy\r\n\r\n--xx'), PIECE.subarray(0, 300), Buffer.from('\r\n--xX\r')])
    const field = '--xXx\r\nContent-Disposition: form-data; name="note"\r\n\r\nfilename="no.zst"\r\n'
    const form = Buffer.concat([Buffer.from(field + FORM.head), bytes, Buffer.from(`\r\n${field}--xXx--\r\n`)])
    const path = join(TMP, 'pieces')
    for (const size of [1, 2, 3, 5, 7, 11, 64, form.length]) {
      const body = new ReadableStream({ start(c) { for (let i = 0; i < form.length; i += size) c.enqueue(new Uint8Array(form.subarray(i, i + size))); c.close() } })
      const got = await receiveFormFile(new Request('http://x/', { method: 'POST', headers: { 'content-type': FORM.type }, body }), path, MiB)
      expect([size, got]).toEqual([size, { name: 'b.zst', bytes: bytes.length }])
      expect(readFileSync(path).equals(bytes)).toBe(true)
      rmSync(path)
    }
    // Without its last boundary it has not come whole.
    const short = new Request('http://x/', { method: 'POST', headers: { 'content-type': FORM.type }, body: form.subarray(0, form.length - field.length - 20) })
    expect([await receiveFormFile(short, path, MiB), existsSync(path)]).toEqual([null, false])
  })

  it('leaves nothing of one whose connection was cut', async () => {
    await send(app, upload(), 20, { token: admin, form: FORM, cut: 5 })
    for (let i = 0; i < 100 && staged().length; i++) await Bun.sleep(20)
    expect(staged()).toEqual([])
  }, 60_000)
})

describe('every other request (#1729)', () => {
  it('stays at 128 MiB: more is refused unread, whoever asks', async () => {
    for (const path of ['/api/auth/login', '/api/echo', `/api/org/${orgId}/files/upload`, `/api/org/${orgId}/backup/upload/more`, '/api/none']) {
      const res = await send(app, path, 140, { token: admin })
      expect([path, res.status, res.json?.code]).toEqual([path, 413, 'body_too_large'])
      expect(res.sent).toBeLessThan(16)
    }
  }, 60_000)

  it('an organisation\'s address passes no more on, the upload neither: lgrai.app has asked for no session there', async () => {
    const res = await send(app, upload(), 140, { token: admin, form: FORM, host: `shop.${config.idp.addressApex}` })
    expect([res.status, res.json?.code]).toEqual([413, 'body_too_large'])
  }, 60_000)

  it('is counted where it states no length, however its body is read, and one within the limit reads as before', async () => {
    for (const [path, type] of [['/api/echo', 'text/plain'], ['/api/echo', 'application/json'], ['/api/raw', 'application/octet-stream']]) {
      const res = await send(small, path, 2, { chunked: true, form: { type, head: '', tail: '.' } })
      expect([path, type, res.status, res.json?.code]).toEqual([path, type, 413, 'body_too_large'])
    }
    expect((await send(small, '/api/raw', 2, { chunked: true })).json).toEqual({ got: 2 * MiB })
    expect((await send(small, '/api/echo', 1, { chunked: true, type: 'text/plain' })).json).toEqual({ got: MiB + 2 })
  }, 60_000)
})

describe('the time the backup routes have (#1729)', () => {
  it('the upload, the inspection and the restore ask for a long request each', async () => {
    const asked = spyOn(app.server!, 'timeout')
    try {
      const at = `http://127.0.0.1:${app.server!.port}/api/org/${orgId}/backup`
      const post = async (path: string, body: any) => {
        asked.mockClear()
        const res = await fetch(`${at}${path}`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) }, body: body instanceof FormData ? body : JSON.stringify(body) })
        return { status: res.status, json: await res.json() as any, seconds: asked.mock.calls.map(c => c[1]) }
      }
      const form = new FormData()
      form.append('note', 'a field beside the file')
      form.append('file', new File([PIECE.subarray(0, 1000)], 'архив 1.zst'))
      const sent = await post('/upload', form)
      expect([sent.status, sent.json.bytes, sent.seconds]).toEqual([200, 1000, [LONG_REQUEST_SECONDS]])
      expect(readFileSync(join(uploadStagingDir(orgId), sent.json.path.split(/[\\/]/).pop()))).toEqual(PIECE.subarray(0, 1000))

      await runBackupForOrg(orgId, '2026-09-10', { kind: 'full', mail: false, offsite: false })
      const source = { type: 'run', runId: String((await BackupRun.findOne({ orgId }).lean())!._id) }
      const inspected = await post('/restore/inspect', { source })
      expect([inspected.status, inspected.seconds]).toEqual([200, [LONG_REQUEST_SECONDS]])
      const applied = await post('/restore/apply', { source, mode: 'merge', inspectionId: inspected.json._id })
      expect([applied.status, applied.seconds]).toEqual([200, [LONG_REQUEST_SECONDS]])
    } finally {
      asked.mockRestore()
    }
  }, 60_000)

  it('a form with no file, an empty one and a body that is no form are told so, or taken as they are', async () => {
    const post = (body: any, type?: string) => fetch(`http://127.0.0.1:${app.server!.port}${upload()}`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, ...(type ? { 'content-type': type } : {}) }, body })
    const none = new FormData()
    none.append('note', 'x')
    expect((await post(none)).status).toBe(400)
    expect((await post('{}', 'application/json')).status).toBe(400)
    const empty = new FormData()
    empty.append('file', new File([], 'e.zst'))
    const res = await post(empty)
    expect([res.status, ((await res.json()) as any).bytes]).toEqual([200, 0])
    expect(staged().filter(f => f.endsWith('.part'))).toEqual([])
    expect(staged().every(f => statSync(join(uploadStagingDir(orgId), f)).isFile())).toBe(true)
  })

  it('unified.ts asks before anything passes a body on, and listens with the room the upload needs', () => {
    const text = readFileSync(join(import.meta.dir, '../../../api/src/unified.ts'), 'utf8')
    expect(text.indexOf('.onRequest(bodyLimit())')).toBeGreaterThan(0)
    expect(text.indexOf('.onRequest(bodyLimit())')).toBeLessThan(text.indexOf('.onRequest(tunnelRouter())'))
    expect(text).toContain('maxRequestBodySize: serverBodyMax()')
    expect(serverBodyMax()).toBeGreaterThan(MAX_WAS)
  })
})
