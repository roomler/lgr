/**
 * FR-20.16 / FR-20.23 (plan step P1-3) — the API's control socket: `status` and `stop`, for the
 * supervisor and nothing else; a backup before an update (P1-8d); and the mirror's pages (P3-2b),
 * which the supervisor sends on the bulk socket without reading them.
 *
 * Not HTTP on a TCP port. It is an AF_UNIX socket (Windows 10 1803 and later have them too), in a
 * directory only the service account and administrators can open: no ingress (the LAN, the tunnel
 * or the console) can reach it, and no other local user can bind its name first. Every request
 * still carries the front secret.
 *
 * ⚠ Measured on Bun 1.4.4 for Windows:
 * - `Bun.serve({ unix })` serves HTTP on an AF_UNIX path, but not on a named pipe (ENOENT);
 * - a path longer than `sun_path` (108 bytes) fails with ENAMETOOLONG, so the supervisor's path
 *   is short (`<data>\run\api.sock`).
 *
 * ⚠ Measured on Bun 1.4.4, Linux and Windows: `server.timeout(request, n)` lifts the 10 s idle limit
 * over TCP and does NOTHING on a unix socket, for any n. Only `idleTimeout` in `Bun.serve` does. Until
 * that was found, a request held longer was cut at ~12 s with an empty EOF, which the supervisor reads
 * as "the control socket's answer has no end of headers".
 */
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { instanceNames } from 'config'
import { countWork } from 'services/background/work-in-flight'
import type { AtWork } from './at-work.js'
import { FRONT_HEADER, secretMatches } from './front-guard.js'

export interface ControlHandlers {
  status: () => Promise<Record<string, unknown>> | Record<string, unknown>
  /**
   * B44: how many fiscal operations are in flight, `{ fiscalInFlight }`, read from memory only, no database: the
   * supervisor asks it each second while the API stops (`packages/server/src/child.rs#FISCAL_ASK`) and keeps its long
   * grace while it says one is, so it must answer in time on a loaded shop PC where `/status` may not.
   */
  fiscal?: () => Record<string, unknown>
  /**
   * #1283 (FR-20 B52): whether anything is still at work here, and what (`front/at-work.ts`), from memory only, as
   * `fiscal`: a handover's drain asks it every 100 ms.
   */
  work?: () => AtWork
  /**
   * #1283 (FR-20 B52): `POST /drain` pauses the schedulers for a handover, or renews the pause, and answers for how long
   * it holds; `POST /drain/end` ends it (`scheduler/registry.ts#pauseSchedulers`). A master's only.
   */
  drain?: { begin: () => Record<string, unknown>; end: () => Record<string, unknown> }
  /**
   * FR-20.127 (B52): the moves of an organization this server has in work, by their own record (`moves-in-work.ts`): no
   * handover begins, and a drain is called off, while there is one. It reads the database. A master's only.
   */
  moves?: () => Promise<{ inWork: string[] }>
  /**
   * Begin the graceful stop. Called after the answer has gone out, but for `POST /stop?onlyIfIdle=1` (FR-20.127, B52), a
   * handover's: judged by {@link work} and begun in one turn of this loop, so nothing begins between, or refused with a
   * 409 that names what is at work.
   */
  stop: (reason: string) => void
  /**
   * FR-20.20 (plan step P1-8d): back up every org homed here, now, and answer once it is done. The
   * update helper asks for it, through the supervisor, before it switches to a new version.
   */
  backup?: (byHand: boolean) => Promise<{ ok: boolean } & Record<string, unknown>>
  /** #1799: whether the disk has room for a new version (its bytes at most while it is unpacked, and after) and that backup. */
  updateRoom?: (version: { peakBytes: number; staysBytes: number }) => Promise<{ ok: boolean } & Record<string, unknown>>
  /**
   * FR-20.18 (#350): what the supervisor's setup console needs to know about this server: the orgs
   * homed here with their owner and admins (setup's last step makes them `BACKUP_SYS_ADMINS`), and
   * how many desktops are paired. Never a password, a token or anything a page could replay.
   */
  setup?: () => Promise<Record<string, unknown>>
  /** FR-20.64 (plan step P3-2b): the mirror's pages, and global's resends. */
  replication?: ReplicationHandlers
  /**
   * #980: run the contract migrations this start held, once the supervisor has seen the update
   * confirmed (`migrations/start.ts#releaseHeld`). Answers at once; the supervisor asks again until the
   * answer says `released`.
   */
  migrations?: { release: () => Promise<Record<string, unknown>> }
  /**
   * B51 step 3: the supervisor's word to an API that stands by to serve (`front/standby.ts#serve`), in the handover's
   * hold, with the names of the APIs it knows are gone (`?gone=`, FR-20.127). Answers once it serves (`serving: true`, the word), or why it does not (500: it stays a standby).
   */
  serve?: (gone: string[]) => Promise<{ serving: boolean } & Record<string, unknown>>
  /** FR-20.152: the update helper takes up the way back asked on the server's page (`?ask=`), right before it marks it: whether it stands still. */
  takeUpWayBack?: (ask: string) => Promise<boolean>
  /** FR-20.153: an ask lgrai.app said down the link; null when it is none. */
  cloudAsk?: (frame: unknown) => Promise<object | null>
}

export interface ReplicationHandlers {
  /** Where each captured org's journal stands. */
  status: () => Promise<Record<string, unknown>>
  /** The next page above global's watermark: its bytes, nothing to send, or why not. */
  page: (body: unknown) => Promise<
    | { status: 200; bytes: Uint8Array; fromSeq: number; toSeq: number; chainHash: string; rows: number }
    | { status: 204 }
    | { status: 409; refused: string; detail: string }
  >
  /** Global's resend after a collision, as it sent it (EJSON: the ids keep their types). */
  resend: (text: string) => Promise<{ journaled: number }>
  /** FR-20.69 (P3-3): a chunk of a file global asked for, framed; or why there is none. */
  blob?: (body: unknown) => Promise<
    | { status: 200; bytes: Uint8Array; size: number; length: number }
    | { status: 404; code: string; detail: string }
    | { status: 409; refused: string; detail: string }
  >
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * #1283: the asks that write, each counted as work while it runs (`GET /work`), also when the supervisor has given up on
 * its answer. Not the reads: a mirror's page or a file's chunk cut by a stop is asked again of the next API.
 */
const WRITES = new Set(['/backup', '/backup/room', '/replication/resend', '/serve', '/way-back/take-up', '/way-back/cloud'])

export function startControlSocket(path: string, secret: string, handlers: ControlHandlers): { close: () => void } {
  mkdirSync(dirname(path), { recursive: true })
  // A socket left by a crash would make the bind fail, and its directory belongs to us alone.
  rmSync(path, { force: true })
  const answer = (request: Request): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url)
    return WRITES.has(pathname) ? countWork('control', pathname, () => route(request, pathname, searchParams)) : route(request, pathname, searchParams)
  }
  const route = async (request: Request, pathname: string, asked: URLSearchParams): Promise<Response> => {
    if (!secretMatches(request.headers.get(FRONT_HEADER), secret)) return json(403, { code: 'front_required' })
    if (request.method === 'GET' && pathname === '/work' && handlers.work) return json(200, handlers.work())
    if (request.method === 'POST' && pathname === '/drain' && handlers.drain) return json(200, handlers.drain.begin())
    if (request.method === 'POST' && pathname === '/drain/end' && handlers.drain) return json(200, handlers.drain.end())
    if (request.method === 'GET' && pathname === '/moves' && handlers.moves) {
      // One that cannot be read is said so, never answered as none.
      return handlers.moves().then(moves => json(200, moves), () => json(500, { code: 'moves_unreadable' }))
    }
    if (request.method === 'GET' && pathname === '/fiscal' && handlers.fiscal) return json(200, handlers.fiscal())
    if (request.method === 'GET' && pathname === '/status') return json(200, await handlers.status())
    if (request.method === 'GET' && pathname === '/setup' && handlers.setup) return json(200, await handlers.setup())
    if (request.method === 'POST' && pathname === '/serve' && handlers.serve) {
      const answer = await handlers.serve(instanceNames(asked.get('gone')))
      return json(answer.serving ? 200 : 500, answer)
    }
    if (request.method === 'POST' && pathname === '/migrations/release' && handlers.migrations) return json(200, await handlers.migrations.release())
    if (request.method === 'POST' && pathname === '/way-back/take-up' && handlers.takeUpWayBack) {
      // One that cannot be read is said so, never answered as ended.
      return handlers.takeUpWayBack(asked.get('ask') ?? '').then(stands => json(200, { stands }), () => json(500, { code: 'ask_unreadable' }))
    }
    if (request.method === 'POST' && pathname === '/way-back/cloud' && handlers.cloudAsk) {
      const said = await handlers.cloudAsk(await request.json().catch(() => /* no ask */ null))
      return said ? json(200, said) : json(400, { code: 'no_ask' })
    }
    if (request.method === 'POST' && pathname === '/backup' && handlers.backup) {
      // Awaited: the helper switches only on an answer that says the backup is done.
      const result = await handlers.backup(asked.has('byHand'))
      return json(result.ok ? 200 : 500, result)
    }
    if (request.method === 'POST' && pathname === '/backup/room' && handlers.updateRoom) {
      const bytes = (name: string) => Number(/^\d{1,15}$/.exec(asked.get(name) ?? '')?.[0] ?? NaN)
      const version = { peakBytes: bytes('peak'), staysBytes: bytes('stays') }
      if (Number.isNaN(version.peakBytes + version.staysBytes)) return json(400, { code: 'bad_request' })
      // No room is an answer, and the API's: the helper then downloads nothing.
      return json(200, await handlers.updateRoom(version))
    }
    if (handlers.replication && (pathname === '/replication' || pathname.startsWith('/replication/'))) {
      try {
        return await replicationRoute(request, pathname, handlers.replication)
      } catch (e: any) {
        // A malformed ask is the supervisor's bug, said back to it; anything else is the API's.
        if (e?.status === 400) return json(400, { code: 'bad_request', message: String(e.message ?? e) })
        throw e
      }
    }
    if (request.method === 'POST' && pathname === '/stop' && asked.has('onlyIfIdle') && handlers.work) {
      // ⚠ No await between the look and the stop.
      const work = handlers.work()
      if (!work.idle) return json(409, { code: 'at_work', ...work })
      handlers.stop('control socket, nothing at work')
      return json(202, { ok: true, stopping: true })
    }
    if (request.method === 'POST' && pathname === '/stop') {
      // Answered first: the stop closes this socket, and the supervisor waits for the exit.
      setTimeout(() => handlers.stop('control socket'), 0)
      return json(202, { ok: true, stopping: true })
    }
    return json(404, { code: 'not_found' })
  }
  // A handler, not an outbound call: named, so the FR-20.53 deadline scan does not read it as one.
  // No idle limit: a backup takes minutes, a mirror page or a file's first chunk more than 10 s on a
  // slow till PC. Only the supervisor reaches this socket, and it puts its own deadline on every call.
  const server = Bun.serve({ unix: path, fetch: answer, maxRequestBodySize: 1024 * 1024, idleTimeout: 0 })
  // Its directory already keeps everyone else out; on Unix the socket says so too.
  if (process.platform !== 'win32') chmodSync(path, 0o600)
  return {
    close: () => {
      void server.stop(true) // closing: what is left in flight is cut, on purpose
      rmSync(path, { force: true })
    },
  }
}

/**
 * `GET /replication`, `POST /replication/page` (JSON ask; the page's bytes, 204 when there is nothing
 * to send, 409 with the reason), `POST /replication/resend` (EJSON), `POST /replication/blob` (JSON
 * ask; a file chunk's frame, 404 when this server holds no such bytes for the org, 409 with the reason).
 */
async function replicationRoute(request: Request, pathname: string, r: ReplicationHandlers): Promise<Response> {
  if (request.method === 'GET' && pathname === '/replication') return json(200, await r.status())
  if (request.method === 'POST' && pathname === '/replication/page') {
    // A page of 1,000 documents is read in one snapshot.
    const answer = await r.page(await request.json().catch(() => null))
    if (answer.status === 204) return new Response(null, { status: 204 })
    if (answer.status === 409) return json(409, { refused: answer.refused, detail: answer.detail })
    return new Response(answer.bytes as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        'content-type': 'application/x-lgr-page',
        'x-lgr-page-from': String(answer.fromSeq),
        'x-lgr-page-to': String(answer.toSeq),
        'x-lgr-page-hash': answer.chainHash,
        'x-lgr-page-rows': String(answer.rows),
      },
    })
  }
  if (request.method === 'POST' && pathname === '/replication/resend') return json(200, await r.resend(await request.text()))
  if (request.method === 'POST' && pathname === '/replication/blob' && r.blob) {
    // The first chunk of a file hashes all of it: an archive unit may be hundreds of MB.
    const answer = await r.blob(await request.json().catch(() => null))
    if (answer.status === 404) return json(404, { code: answer.code, detail: answer.detail })
    if (answer.status === 409) return json(409, { refused: answer.refused, detail: answer.detail })
    return new Response(answer.bytes as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        'content-type': 'application/x-lgr-blob',
        'x-lgr-blob-size': String(answer.size),
        'x-lgr-blob-length': String(answer.length),
      },
    })
  }
  return json(404, { code: 'not_found' })
}
