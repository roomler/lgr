/**
 * What a request may send, decided before anything parses it.
 *
 * Elysia reads and parses a body BEFORE a route asks who sent it, so this stands around the whole of the framework
 * ({@link boundBodies}), and every reader of a body goes through it: Elysia's own parsers, a handler's
 * `request.json()`, `text()`, `formData()`. Three things are bounded:
 *
 *  1. the size: little without a signed token, more with one, most on the routes that send whole files of rows;
 *  2. what the text will take in memory once parsed (`services/http/json-weight.ts`), which its size does not say;
 *  3. all that is being read and parsed at one moment: the next request waits its turn.
 *
 * The sockets' messages pass {@link boundedSockets}, for the same reason: Elysia parses a message before the socket's
 * handler has asked who is there.
 *
 * ⚠ A request to an org's address goes to that org's server as it comes, unread here: that server has this same gate.
 */
import type { AnyElysia } from 'elysia'
import { config, nodeRole } from 'config'
import { logger } from 'services/logger'
import { weighJson } from 'services/http/json-weight'
import { SESSION_COOKIE } from 'services/biz/session-token'
import { verifyDesktopToken } from 'services/biz/desktop/desktop.service'
import { verifyNodeToken } from 'services/biz/node/node.service'
import { clientIp } from '../auth/client-ip.js'
import { verifyToken } from '../auth/verify-token.js'
import { addressLabel } from '../tunnel/router.js'

const KIB = 1024
const MIB = 1024 * KIB

export interface BodyLimits {
  /** The body's own size. */
  bytes: number
  /** What it may take in memory once parsed. */
  weight: number
  /** How many objects and lists it may hold: a route makes a row of the database of each (see {@link ROW}). */
  objects: number
}

/** With no signed token: a sign-in, a registration, an invitation. The largest of them is a few KB. */
export const ANONYMOUS: BodyLimits = { bytes: 256 * KIB, weight: 8 * MIB, objects: 5_000 }
/** With one: a document of 10,000 lines, each with how its price came about, is 5 MB and 60,000 objects. */
export const SIGNED: BodyLimits = { bytes: 8 * MIB, weight: 128 * MIB, objects: 100_000 }
/** The routes that take a whole list as JSON, each row of it a document or a line: what lgrai.app's front lets through. */
export const LISTS: BodyLimits = { bytes: 50 * MIB, weight: 256 * MIB, objects: 100_000 }
/** The routes that take a file's rows, each with its own small lists, and write them past the database's models. */
export const IMPORTS: BodyLimits = { ...LISTS, objects: 1_000_000 }
/** A file, in a form or as bytes: Bun's own limit, as ever. */
export const FILE_BYTES = 128 * MIB
/** Parts of one form. An upload sends a file each; the largest seen is a month of scans, some hundreds. */
const FORM_PARTS_MAX = 5_000

const org = '^/api/org/[^/]+'
const IMPORT_ROUTES = [
  `${org}/accounting/import/[a-z-]+$`, // the books' chart, analytics, openings and a month of the journal
  `${org}/accounting/reconciliation/import$`, // a bank statement's text
  `${org}/payroll/import(/[a-z-]+)*$`,
].map(p => new RegExp(p))
const LIST_ROUTES = [
  `${org}/doc-import/(analyze|commit|convert)$`, // the text of a batch of documents, and what was read from it
  `${org}/bills/import/[a-z-]+$`,
  '^/api/node/v1/', // a shop's server: a mail with its files (`relay/mail`), a document to read, its kept sales
  `${org}/warehouse/(inventory-count|movement)(/[^/]+)*$`, // a count of a whole warehouse
  `${org}/warehouse/(product|bulk-pricing|price-list)(/[^/]+)*$`, // the ticked products of a catalogue
].map(p => new RegExp(p))
/**
 * The routes that write a file to the disk as it comes: they never hold it, however large, so each takes one small place
 * for as long as its sender needs, and has a limit of its own. ⚠ Only a route that reads `request.body` piece by piece and
 * lets each go: any other way to read is an error here, since it would hold what nobody has counted.
 */
export const TO_DISK: Array<{ path: RegExp; bytes(): number }> = [
  // The file, and the form round it.
  { path: /^\/api\/org\/[^/]+\/backup\/upload$/, bytes: () => config.backup.restoreMaxUploadBytes + 64 * KIB },
]
/** Stripe signs what it sends, and no token comes with it. Its handler checks the signature over the text, then parses. */
const WEBHOOK = '/api/stripe/webhook'

export class BodyRefusedError extends Error {
  override name = 'BodyRefusedError'
  constructor(readonly status: 401 | 408 | 413 | 422 | 503, readonly code: string, message: string) { super(message) }
}

const tooLarge = (max: number) =>
  new BodyRefusedError(413, 'body_too_large', `This request is larger than this server accepts (${max >= MIB ? `${Math.floor(max / MIB)} MB` : `${Math.floor(max / KIB)} KB`}).`)
const tooHeavy = () =>
  new BodyRefusedError(422, 'body_too_complex', 'This request holds more values than this server can take at once. Send it in smaller parts.')
/** A token came with it, and it is no longer good: said as the routes say it, so the web app signs in again and sends it anew. */
const signInFirst = () => new BodyRefusedError(401, 'unauthenticated', 'Unauthorized')
const busy = () =>
  new BodyRefusedError(503, 'server_busy', 'The server is working on other large requests. Nothing was changed. Try again in a minute.')

export const bodyRefusal = (e: BodyRefusedError) => ({ code: e.code, message: e.message })

/** The refusal an error is, or was made from: Elysia wraps what a parser throws. */
export function asBodyRefusal(e: unknown): BodyRefusedError | null {
  if (e instanceof BodyRefusedError) return e
  const cause = (e as { cause?: unknown } | null | undefined)?.cause
  return cause instanceof BodyRefusedError ? cause : null
}

function answer(e: BodyRefusedError): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store' }
  if (e.status === 503) headers['retry-after'] = '10'
  // It may still be being sent: what comes after this answer is read by nobody.
  if (e.status === 408 || e.status === 503) headers.connection = 'close'
  return Response.json(bodyRefusal(e), { status: e.status, headers })
}

// ── What is held at one moment ──────────────────────────────────────────────────────────────

/**
 * A share of memory that requests take in turn. One caller has at most half of it while others ask, and what is larger
 * than the whole of it is let in alone: a request is never refused for being the largest, only for waiting too long.
 *
 * The line has an end too: Bun takes a body in while its request waits, so those that wait hold memory as well. It is
 * counted for each caller ({@link callerOf}): who has a whole share waiting already is refused the next, and nobody else
 * is, however much one sends. All that wait together are four shares at most.
 */
export class Share {
  private held = 0
  private readonly of = new Map<string, number>()
  private readonly line: Array<{ take: number; who: string; go: () => void }> = []
  /** What all that wait would take, and each caller of them. */
  private waiting = 0
  private readonly waitingOf = new Map<string, number>()
  /** The places that wait to grow ({@link asItComes}), and the one that may grow past the end. */
  private readonly inside: Array<{ take: number; place: object; who: string; go: () => void }> = []
  private past: object | null = null

  constructor(readonly total: number, readonly waitMs = 120_000) {}

  private fits(take: number, who: string): 'yes' | 'full' | 'theirs' {
    const theirs = this.of.get(who) ?? 0
    if (theirs > 0 && theirs + take > this.total / 2) return 'theirs'
    return this.held + take <= this.total ? 'yes' : 'full'
  }

  private give(take: number, who: string): void {
    this.held += take
    this.of.set(who, (this.of.get(who) ?? 0) + take)
  }

  private waits(take: number, who: string): void {
    this.waiting += take
    const theirs = (this.waitingOf.get(who) ?? 0) + take
    if (theirs > 0) this.waitingOf.set(who, theirs)
    else this.waitingOf.delete(who)
  }

  /** Waits for `bytes`, and answers how to give them back. `waiting` is called where it has to wait. */
  async take(bytes: number, who: string, waiting?: () => void): Promise<() => void> {
    const take = Math.min(bytes, this.total)
    if (this.line.length === 0 && this.fits(take, who) === 'yes') this.give(take, who)
    else {
      // One of each caller may wait, however large.
      const theirs = this.waitingOf.get(who) ?? 0
      if (theirs > 0 && theirs + take > this.total) throw busy()
      if (this.waiting > 0 && this.waiting + take > 4 * this.total) throw busy()
      waiting?.()
      await new Promise<void>((resolve, reject) => {
        const me = { take, who, go: () => { clearTimeout(timer); resolve() } }
        const timer = setTimeout(() => {
          this.line.splice(this.line.indexOf(me), 1)
          this.waits(-take, who)
          this.next()
          reject(busy())
        }, this.waitMs)
        this.line.push(me)
        this.waits(take, who)
        this.next()
      })
    }
    let back = false
    return () => {
      if (back) return
      back = true
      this.giveUp(take, who)
    }
  }

  private giveUp(take: number, who: string): void {
    this.held -= take
    const left = (this.of.get(who) ?? 0) - take
    if (left > 0) this.of.set(who, left)
    else this.of.delete(who)
    this.next()
  }

  /**
   * A place for a body that says no length, taken as the body comes: `upTo` waits until there is one for so many bytes in
   * all. The first of it stands in line as anybody. What it grows by does not: that body is held already, and whoever is
   * in the line waits for it to end.
   *
   * ⚠ Bodies that each hold a part and wait for more would wait for one another for ever. So one of them at a time may
   * grow past the end of the share, and past its caller's half: it ends, and the next one may. That is the most this
   * share holds beyond its total: one body.
   */
  asItComes(who: string, waiting?: () => void): { upTo(bytes: number): Promise<void>; back(): void } {
    const place = {}
    let has = 0
    let over = false
    const back = () => {
      over = true
      if (this.past === place) this.past = null
      const all = has
      has = 0
      this.giveUp(all, who)
    }
    return {
      upTo: async (bytes) => {
        const take = Math.min(bytes, this.total) - has
        if (take <= 0 || over) return
        if (has === 0) await this.take(take, who, waiting)
        else if (this.grows(take, place, who)) this.give(take, who)
        else await this.waitInside(take, place, who, waiting)
        has += take
        if (over) back() // its request ended while it waited
      },
      back,
    }
  }

  private grows(take: number, place: object, who: string): boolean {
    if (this.past !== place && this.fits(take, who) !== 'yes') {
      if (this.past) return false
      this.past = place
    }
    return true
  }

  private waitInside(take: number, place: object, who: string, waiting?: () => void): Promise<void> {
    waiting?.()
    return new Promise((resolve, reject) => {
      const me = { take, place, who, go: () => { clearTimeout(timer); resolve() } }
      const timer = setTimeout(() => {
        this.inside.splice(this.inside.indexOf(me), 1)
        reject(busy())
      }, this.waitMs)
      this.inside.push(me)
    })
  }

  /**
   * Lets in who fits, in their order, and who is inside before who is not; one who has too much already is passed over, one
   * the share is too full for is not.
   */
  private next(): void {
    for (let i = 0; i < this.inside.length;) {
      const one = this.inside[i]!
      if (!this.grows(one.take, one.place, one.who)) { i++; continue }
      this.inside.splice(i, 1)
      this.give(one.take, one.who)
      one.go()
    }
    for (let i = 0; i < this.line.length;) {
      const one = this.line[i]!
      const fits = this.fits(one.take, one.who)
      if (fits === 'full') return
      if (fits === 'theirs') { i++; continue }
      this.line.splice(i, 1)
      this.waits(-one.take, one.who)
      this.give(one.take, one.who)
      one.go()
    }
  }
}

/**
 * The bodies as they come, and what is parsed from them. Whoever holds a place among the parsed never waits for one
 * among the bodies, so nobody waits in a circle. Documents and files are apart, so that a document never waits for
 * uploads, and what is large once parsed is apart from what is not, so that a sale never waits for an import; what
 * strangers send is apart from all of it, and holds up nobody who is signed in.
 */
const documents = new Share(96 * MIB)
const files = new Share(256 * MIB)
const parsed = { usual: new Share(256 * MIB), large: new Share(800 * MIB) }
const strangers = { reading: new Share(32 * MIB, 10_000), parsed: new Share(64 * MIB, 10_000) }
/** Under these a request takes no place in line: a sale and a sign-in never do. */
const SMALL_BODY = 64 * KIB
const SMALL_WEIGHT = 1 * MIB
/** What a body that says no length takes at a time, as it comes. */
const STEP = 1 * MIB
/** A document of some 650 lines, each with how its price came about: it waits for no import, and for no larger one. */
const USUAL_WEIGHT = 32 * MIB
/**
 * What a route makes of one object: a document of the database, checked and written. Measured with an invoice of 10,000
 * lines and a contact of 60,000 addresses in a server of 2 GiB (2026-12-28): 7.5 and 9 KB each, all of it together.
 */
const ROW = 8 * KIB
/** And of the rest: the framework's checked copy, and the route's own. */
const COPIES = 3
/** What a large one leaves is tens to hundreds of MB that the engine would not collect for a while. */
const COLLECT_AFTER = 64 * MIB
/**
 * Asks for a collection once the request is answered. ⚠ Never `Bun.gc(true)`: that one stops everybody until it has ended,
 * 0.1 to 0.5 s, longer the more this server holds. After every large one: once a second at most, the heavy runs took a
 * quarter more memory. Never after what is not large, of which one account can send hundreds a second.
 */
function collect(): void {
  setTimeout(() => Bun.gc(false))
}
const workOf = (w: { weight: number; objects: number }) => COPIES * w.weight + ROW * w.objects

// ── Reading ─────────────────────────────────────────────────────────────────────────────────

/** A body that comes slower than 64 KB a second for more than half a minute is given up. */
const readDeadline = (max: number) => 30_000 + (max / (64 * KIB)) * 1000

/**
 * The whole body, given up after `deadlineMs`. One that says no length asks `room` for a place for what has come so far:
 * the time it waits there is not the sender's. `over`: what is said of one that brings more than `max`. ⚠ The timer is cleared as soon as the body is there: one that runs on keeps
 * the body until it ends, minutes after the request has given its place back.
 */
export async function readAll(request: Request, length: number | null, max: number, deadlineMs = readDeadline(length ?? max), room?: Room, over = () => tooLarge(max)): Promise<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let fail!: (e: Error) => void
  const late = new Promise<never>((_, reject) => { fail = reject })
  const until = (ms: number) => { timer = setTimeout(() => fail(new BodyRefusedError(408, 'body_too_slow', 'The request did not arrive in time.')), ms) }
  let left = deadlineMs
  let since = performance.now()
  until(left)
  try {
    if (length !== null) return new Uint8Array(await Promise.race([request.arrayBuffer(), late]))
    // Sent in chunks, it says no length: counted as it comes.
    const pieces: Uint8Array[] = []
    let taken = 0
    const reader = request.body!.getReader()
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), late])
        if (done) break
        taken += value.byteLength
        if (taken > max) throw over()
        pieces.push(value)
        const wait = room?.(taken)
        if (!wait) continue
        clearTimeout(timer)
        left -= performance.now() - since
        await wait
        since = performance.now()
        until(Math.max(left, 0))
      }
    } catch (e) {
      void reader.cancel().catch(() => { /* the sender went first: why it is given up is what is thrown */ })
      throw e
    }
    return Buffer.concat(pieces, taken)
  } finally {
    clearTimeout(timer)
  }
}

/** Asked with what has come of a body so far; answers a wait where that needs a larger place than it has. */
type Room = (come: number) => Promise<void> | null

/** The {@link Room} of a body that says no length: `take` gets its place for so many bytes in all, a {@link STEP} more each time. */
function roomFor(max: number, take: (bytes: number) => Promise<void>): Room {
  let has = SMALL_BODY
  return (come) => {
    if (come <= has) return null
    has = Math.min(Math.ceil(come / STEP) * STEP, max)
    return take(has)
  }
}

const READERS = ['arrayBuffer', 'blob', 'bytes', 'text', 'json', 'formData'] as const

/**
 * Sets how this request is read, on the request itself and not on a copy: Bun's server knows this one
 * (`server.timeout`, `requestIP`), and Elysia hands it to the routes.
 */
function readThrough(request: Request, readers: Partial<Record<(typeof READERS)[number], () => Promise<unknown>>>, body?: () => ReadableStream<Uint8Array> | null): void {
  for (const [name, value] of Object.entries(readers)) Object.defineProperty(request, name, { configurable: true, value })
  if (body) Object.defineProperty(request, 'body', { configurable: true, get: body })
}

/** What Elysia parses as JSON: the type's thirteenth letter alone decides it there. */
const isJson = (type: string) => type.charCodeAt(12) === 106 || /json/i.test(type)
/** Its thirteenth letter decides this too: `application/xml` is read as a form's fields. */
const isFields = (type: string) => !isJson(type) && type.charCodeAt(12) === 120
/** What a letter of such fields takes at most: `a&b&c` is an object with a key for every two (measured below 64). */
const FIELDS_WEIGHT = 64

/** The parts of a form counted in its bytes, before each is made an object of its own. */
function tooManyParts(form: Buffer, type: string): boolean {
  const mark = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type)
  if (!mark) return false // no form at all: its reader says so
  const boundary = Buffer.from(`--${mark[1] ?? mark[2]}`)
  let parts = 0
  for (let at = form.indexOf(boundary); at >= 0; at = form.indexOf(boundary, at + boundary.length)) if (++parts > FORM_PARTS_MAX + 1) return true
  return false
}

/** A form's fields, before Elysia parses the ones that look like JSON and makes lists of the names that number them. */
function checkForm(form: FormData, limit: BodyLimits): void {
  let weight = 0, objects = 0
  form.forEach((value, name) => {
    // `a[999]`: a list with a place for each number up to it.
    for (const c of name) if (c === '[') weight += 9_000; else if (c === '.') weight += 100
    if (typeof value === 'string' && /^\s*[[{"]/.test(value)) {
      const w = weighJson(Buffer.from(value), limit.weight - weight)
      weight += w.weight
      objects += w.objects
      if (w.over || objects > limit.objects) throw tooHeavy()
    }
    if (weight > limit.weight) throw tooHeavy()
  })
}

// ── Who sends it ────────────────────────────────────────────────────────────────────────────

const cookieToken = (cookies: string | null) =>
  (cookies ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1)

const tokensOf = (request: Request): string[] =>
  [/^(?:bearer\s+)?(\S+)$/i.exec((request.headers.get('authorization') ?? '').trim())?.[1], cookieToken(request.headers.get('cookie'))].filter(t => !!t) as string[]
const hasToken = (request: Request) => tokensOf(request).length > 0

/**
 * The caller: the one whom the shares and their lines are counted for. An account, on every device it is signed in on; a
 * till or a shop's server where it speaks for itself, with its own token. ⚠ Never the organisation: a colleague who sends
 * twenty files must not cost the till its sale. And with no token the address it comes from, which the front writes.
 *
 * Who signed this request's token, or null. The signature alone, for the size of a body and nothing else: whether the
 * session still holds and what it may do is the route's own question, asked after this as before.
 */
async function callerOf(request: Request): Promise<string | null> {
  for (const token of tokensOf(request)) {
    const session = await verifyToken(token)
    if (session) return String(session.id ?? session.iid ?? 'session')
    const desktop = verifyDesktopToken(token)
    if (desktop) return `desktop:${desktop.desktopId}`
    const node = verifyNodeToken(token)
    if (node) return `node:${node.nodeId}`
  }
  return null
}

/** For an org's address the request is another server's: it goes there as it comes. */
const isForAnotherServer = (request: Request) => nodeRole() === 'global' && addressLabel(request.headers.get('host')) !== null

interface Admitted {
  /** What to do when the request has ended. */
  done(): void
  /** Why its body was broken off while its route read it: the route may have said something else of it, or nothing. */
  brokenOff: BodyRefusedError | null
}

/** Reads and weighs the body, or sets how it will be read. `waiting`: it waits its turn; `goesOn`: it has it. */
async function admit(request: Request, waiting: () => void, goesOn: () => void): Promise<Admitted> {
  const type = request.headers.get('content-type') ?? ''
  const stated = request.headers.get('content-length')
  const length = stated === null || request.headers.has('transfer-encoding') ? null : Number(stated)
  const path = new URL(request.url).pathname.replace(/\/+$/, '')
  const file = !isJson(type) && !isFields(type) && !/^text\//i.test(type)

  // Small and light is nearly every request: nobody's token is looked at for it.
  let limits = path === WEBHOOK ? { ...ANONYMOUS, bytes: MIB } : ANONYMOUS
  let who: string | null = null
  const toDisk = file ? TO_DISK.find(r => r.path.test(path)) : undefined
  const fileBytes = toDisk?.bytes() ?? FILE_BYTES
  const ask = async () => {
    who = await callerOf(request)
    if (!who) return
    limits = IMPORT_ROUTES.some(r => r.test(path)) ? IMPORTS : LIST_ROUTES.some(r => r.test(path)) ? LISTS : SIGNED
    if (file) limits = { ...limits, bytes: fileBytes }
    if (isFields(type)) limits = { ...limits, bytes: MIB }
  }
  if (length === null || length > SMALL_BODY) await ask()
  if (length !== null && length > limits.bytes) {
    if (!who && length <= fileBytes && hasToken(request)) throw signInFirst()
    throw tooLarge(limits.bytes)
  }
  /** Said once more has come than was stated or may be. With a token that is no longer good, whoever is there signs in again (#1765). */
  const over = () => (!who && hasToken(request) ? signInFirst() : tooLarge(limits.bytes))

  const back: Array<() => void> = []
  const giveBack = () => { for (const b of back) b() }
  const admitted: Admitted = { done: giveBack, brokenOff: null }
  try {
    const caller = who ?? `address:${clientIp(request.headers.toJSON()) ?? ''}`
    const lineFor = (bytes: number) => (who ? (file || bytes > SIGNED.bytes ? files : documents) : strangers.reading)
    if (toDisk && who) {
      back.push(await files.take(STEP, who, waiting))
      const passed = length === null && request.body ? request.body.pipeThrough(atMost(limits.bytes, () => null, (e) => { admitted.brokenOff = e })) : null
      const never = async () => { throw new Error('This route is one that writes its body to the disk (TO_DISK): it reads request.body, piece by piece') }
      readThrough(request, Object.fromEntries(READERS.map(name => [name, never])), passed ? () => passed : undefined)
      return admitted
    }
    /** A form or a file is there twice: as it came, and as its route reads it. */
    const copies = file ? 2 : 1
    if (length !== null && copies * length > SMALL_BODY) back.push(await lineFor(length).take(copies * length, who ?? caller, waiting))
    // One that says no length (every one through an org's address) takes a place for what it brings, never for what it might.
    const places = new Map<Share, ReturnType<Share['asItComes']>>()
    const room = roomFor(limits.bytes, async (bytes) => {
      const line = lineFor(bytes)
      let place = places.get(line)
      if (!place) {
        place = line.asItComes(who ?? caller, waiting)
        places.set(line, place)
        back.push(place.back)
      }
      await place.upTo(copies * bytes)
      // A document that has become too large for the documents: its whole place is among the files now.
      for (const [other, was] of places) if (other !== line) { was.back(); places.delete(other) }
      goesOn()
    })
    if (file) {
      // A form or a file is read by its route, if at all: its place is taken for as long as the route works on it.
      const brokenOff = (e: BodyRefusedError) => { admitted.brokenOff = e }
      const bounded = length === null && request.body ? new Response(request.body.pipeThrough(atMost(limits.bytes, room, brokenOff, over)), { headers: { 'content-type': type } }) : null
      // A route that refuses before it reads leaves the passed-on body half way: it is let go with the request.
      if (bounded) back.push(() => { if (!bounded.bodyUsed) void bounded.body?.cancel().catch(() => { /* it is being read, or has ended */ }) })
      const all = bounded ? () => bounded.arrayBuffer() : request.arrayBuffer.bind(request)
      const at = limits
      readThrough(request, {
        ...(bounded ? { arrayBuffer: () => bounded.arrayBuffer(), blob: () => bounded.blob(), bytes: () => bounded.bytes(), text: () => bounded.text() } : {}),
        json: async () => parseWeighed(new Uint8Array(await all()), at),
        formData: async () => {
          const bytes = Buffer.from(await all())
          if (tooManyParts(bytes, type)) throw tooHeavy()
          const form = await new Response(bytes, { headers: { 'content-type': type } }).formData() as unknown as FormData
          checkForm(form, at)
          return form
        },
      }, bounded ? () => bounded.body : undefined)
      return admitted
    }

    let bytes = await readAll(request, length, limits.bytes, undefined, room, over)
    if (bytes.byteLength > limits.bytes) throw over()
    let work = isFields(type) ? FIELDS_WEIGHT * bytes.byteLength : bytes.byteLength
    if (isJson(type) && path !== WEBHOOK) {
      const weigh = () => { const w = weighJson(bytes, limits.weight); return { ...w, over: !!w.over || w.objects > limits.objects } }
      let w = weigh()
      if (!who && (w.over || workOf(w) > SMALL_WEIGHT)) {
        await ask()
        if (who && w.over) w = weigh()
      }
      if (w.over) throw !who && hasToken(request) ? signInFirst() : tooHeavy()
      work = workOf(w)
    }
    back.push(() => { bytes = new Uint8Array() }) // the request object may outlive its answer
    if (work > SMALL_WEIGHT) {
      const share = !who ? strangers.parsed : work > USUAL_WEIGHT ? parsed.large : parsed.usual
      const place = await share.take(work, who ?? caller, waiting)
      back.push(place)
      if (work > COLLECT_AFTER) back.push(collect)
    }
    const held = () => new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { 'content-type': type } })
    readThrough(request, {
      arrayBuffer: () => held().arrayBuffer(), blob: () => held().blob(), bytes: () => held().bytes(), text: () => held().text(),
      // Sent in chunks, a JSON body may have been none at all: Bun reads that as null.
      json: async () => (length === null && !bytes.byteLength ? null : isJson(type) && path !== WEBHOOK ? held().json() : parseWeighed(bytes, limits)), formData: () => held().formData(),
    }, () => held().body)
    return admitted
  } catch (e) {
    giveBack()
    throw e
  }
}

function parseWeighed(bytes: Uint8Array, limit: BodyLimits): unknown {
  const w = weighJson(bytes, limit.weight)
  if (w.over || w.objects > limit.objects) throw tooHeavy()
  return JSON.parse(new TextDecoder().decode(bytes))
}

/**
 * Passes a body on as there is `room` for it, and breaks it off once more than `max` has come. While a piece waits, Bun
 * takes no more of the body from its sender (measured: 0.1 to 6 MB stand between them, in Bun 1.4.4 and 1.4.5).
 */
function atMost(max: number, room: Room, brokenOff: (e: BodyRefusedError) => void, over = () => tooLarge(max)): TransformStream<Uint8Array, Uint8Array> {
  let taken = 0
  return new TransformStream({
    async transform(piece, out) {
      taken += piece.byteLength
      try {
        if (taken > max) throw over()
        await room(taken)
        out.enqueue(piece)
      } catch (e) {
        if (e instanceof BodyRefusedError) brokenOff(e)
        out.error(e)
      }
    },
  })
}

/** A request made inside this process says no length: then its body itself is asked. */
const hasBody = (request: Request) => {
  if (request.method === 'GET' || request.method === 'HEAD') return false
  const stated = request.headers.get('content-length')
  return stated === null ? request.headers.has('transfer-encoding') || request.body !== null : Number(stated) !== 0
}

/** What {@link boundBodies} needs of Bun's server. */
interface RequestServer { timeout?(request: Request, seconds: number): void }

/** Around every request: one with no body passes as it is. `serverOf`: the server that listens, null where none does. */
function boundedBodies<A extends unknown[], R>(handle: (...args: A) => R, serverOf: () => RequestServer | null): (...args: A) => R {
  return (...args) => {
    const request = args[0] as Request
    if (!hasBody(request) || isForAnotherServer(request)) return handle(...args)
    return (async () => {
      const refuse = (e: BodyRefusedError) => {
        logger.warn({ code: e.code, method: request.method, bytes: request.headers.get('content-length') }, 'A request was refused by what it sent')
        return answer(e)
      }
      // Bun cuts a request that has no answer after 30 s (`long-request.ts`): one that waits its turn is given the time to.
      let waited = false
      const waiting = () => { waited = true; serverOf()?.timeout?.(request, 240) }
      const goesOn = () => {
        if (waited) serverOf()?.timeout?.(request, 30)
        waited = false
      }
      let admitted: Admitted
      try {
        admitted = await admit(request, waiting, goesOn)
        goesOn()
      } catch (e) {
        if (!(e instanceof BodyRefusedError)) throw e
        return refuse(e)
      }
      try {
        const said = await handle(...args)
        // A route that reads its form itself takes any failure for "no file was sent".
        return admitted.brokenOff && said instanceof Response && said.status >= 400 ? refuse(admitted.brokenOff) : said
      } finally {
        admitted.done()
      }
    })() as R
  }
}

/**
 * Puts the bounds around everything this app answers (`unified.ts`). ⚠ The server is asked of the app: on a server that
 * listens, Elysia calls what stands around it with the request alone.
 */
export function boundBodies<A extends AnyElysia>(app: A): A {
  app.wrap((handle: (...args: any[]) => unknown) => boundedBodies(handle, () => app.server as RequestServer | null))
  return app
}

// ── The sockets ─────────────────────────────────────────────────────────────────────────────

/** A message that is JSON: a till's, a server's, a page's. They are a few KB; what is large there is sent as bytes. */
export const SOCKET_MESSAGE = { bytes: 4 * MIB, weight: 32 * MIB }
/** The largest frame: a page of the mirror, as bytes. Bun's own limit, written down. */
const SOCKET_FRAME_MAX = 16 * MIB

/** Whether a socket's message may be parsed. Bytes that begin no JSON are a page, a file's piece or the tunnel's: not parsed. */
export function socketMessageFits(message: string | Uint8Array): boolean {
  if (typeof message === 'string') return message.length <= SOCKET_MESSAGE.bytes && !weighJson(Buffer.from(message), SOCKET_MESSAGE.weight).over
  let i = 0
  while (i < message.length && (message[i] === 32 || (message[i]! >= 9 && message[i]! <= 13))) i++
  if (i < message.length && message[i] !== 123 && message[i] !== 91) return true
  return message.byteLength <= SOCKET_MESSAGE.bytes && !weighJson(message, SOCKET_MESSAGE.weight).over
}

/** `listen`'s `websocket`: every socket's messages come through here before Elysia, which parses them, has them. */
export const boundedSockets = {
  maxPayloadLength: SOCKET_FRAME_MAX,
  message(ws: any, message: string | Buffer): void {
    if (!socketMessageFits(message)) {
      logger.warn({ bytes: message.length }, 'A socket was closed by what it sent: a message that is too large to take')
      ws.close(1009, 'message_too_large')
      return
    }
    ws.data.message?.(ws, message)
  },
}
