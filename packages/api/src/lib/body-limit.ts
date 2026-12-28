import { config, nodeRole } from 'config'
import { addressLabel } from '../tunnel/router.js'

/**
 * #1729: how much of a request's body this server takes. One route, the backup screen's upload, takes what
 * `BACKUP_RESTORE_MAX_UPLOAD_BYTES` allows (1 GiB); every other one stays at Bun's own default, which they always had.
 *
 * Bun has one limit for the whole server (`maxRequestBodySize`), so it is raised for all and the old one is kept here,
 * before anything reads a body. That matters because Elysia parses a body BEFORE the session is asked for: with the
 * limit merely raised, a stranger's gigabyte to any route was held in memory and only then answered 401.
 *
 * What is not read is not held: Bun takes a body from the socket as it is read (measured 2026-12-28, 1.4.5: 600 MiB sent
 * to a handler that answered after 3 s without reading took 3 MiB). So the upload's own route reads nothing until it
 * knows who asks (`parse: 'none'`), and then a piece at a time onto the disk (`form-file.ts`).
 */
export const REQUEST_BODY_MAX = 128 * 1024 * 1024
const BACKUP_UPLOAD = /^\/api\/org\/[^/]+\/backup\/upload\/?$/

/**
 * `maxRequestBodySize` for `listen`. Over it Bun answers a bare 413 by itself, so it stands well above what the upload
 * takes: a bundle up to four times too large is still told so in words, by its route, before its body is read.
 */
export const serverBodyMax = (): number => Math.max(REQUEST_BODY_MAX, 4 * config.backup.restoreMaxUploadBytes)

export class BodyTooLargeError extends Error {
  override name = 'BodyTooLargeError'
  constructor(readonly max: number) {
    super(`This request is larger than this server accepts (${Math.floor(max / 1024 / 1024)} MB).`)
  }
}

export const bodyTooLarge = (e: BodyTooLargeError) => ({ code: 'body_too_large', message: e.message })

/** The one route that takes more. Never through an org's address: lgrai.app passes such a request on before anyone has checked its session. */
function takesABackup(request: Request): boolean {
  if (request.method !== 'POST' || !BACKUP_UPLOAD.test(new URL(request.url).pathname)) return false
  return nodeRole() !== 'global' || addressLabel(request.headers.get('host')) === null
}

/** The `onRequest` hook, before every other that may read or pass on a body. */
export function bodyLimit(max = REQUEST_BODY_MAX) {
  return ({ request }: { request: Request }): Response | undefined => {
    const length = Number(request.headers.get('content-length') ?? 0)
    if (length > max) {
      if (takesABackup(request)) return
      return Response.json(bodyTooLarge(new BodyTooLargeError(max)), { status: 413, headers: { 'cache-control': 'no-store' } })
    }
    if (request.headers.has('transfer-encoding') && !takesABackup(request)) boundUnknownLength(request, max)
  }
}

/** Passes a body on and breaks it off with a {@link BodyTooLargeError} once more than `max` has come. */
export function atMost(max: number): TransformStream<Uint8Array, Uint8Array> {
  let taken = 0
  return new TransformStream({
    transform(piece, out) {
      taken += piece.byteLength
      if (taken > max) out.error(new BodyTooLargeError(max))
      else out.enqueue(piece)
    },
  })
}

/**
 * A body sent in chunks says no length (a proxy may pass one on so), so it is counted as it is read. On the request itself,
 * not on a copy of it: Bun's server knows this one (`server.timeout`, `requestIP`), and Elysia hands it to the routes.
 */
function boundUnknownLength(request: Request, max: number): void {
  const { body } = request // before it is shadowed below; asked for, it is not yet read
  if (!body) return
  const bounded = new Response(body.pipeThrough(atMost(max)), { headers: { 'content-type': request.headers.get('content-type') ?? '' } })
  Object.defineProperty(request, 'body', { configurable: true, get: () => bounded.body })
  for (const read of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'] as const) {
    Object.defineProperty(request, read, { configurable: true, value: () => bounded[read]() })
  }
}
