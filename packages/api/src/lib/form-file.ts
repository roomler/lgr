import { open, rm } from 'node:fs/promises'

/** What stands before a part's bytes (its name, the file's name, its type): far more than any browser writes. */
const PART_HEAD_MAX = 16 * 1024
/** What a form may hold beside its file. */
const FORM_ROOM = 64 * 1024
const HEAD_END = Buffer.from('\r\n\r\n')

/** The file is larger than its route takes. */
export class BodyTooLargeError extends Error {
  override name = 'BodyTooLargeError'
  constructor(readonly max: number) {
    super(`This file is larger than this server accepts (${Math.floor(max / 1024 / 1024)} MB).`)
  }
}

export interface ReceivedFile {
  /** The name the sender gave it: their text, never a path. */
  name: string
  bytes: number
}

/**
 * #1729: the first file of a multipart form, written to `path` a piece at a time as it arrives. Null when the form has no file, or
 * the body is no form.
 *
 * Over `max` it stops with a {@link BodyTooLargeError}: before anything is read where the request says its length. A
 * file that did not come whole (the limit, a connection cut, a full disk) leaves nothing at `path`.
 *
 * The route that calls it says `parse: 'none'`, or Elysia has read the body already.
 */
export async function receiveFormFile(request: Request, path: string, max: number): Promise<ReceivedFile | null> {
  const boundary = /^multipart\/form-data\b.*;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(request.headers.get('content-type') ?? '')
  if (!boundary || !request.body) return null
  if (Number(request.headers.get('content-length') ?? 0) > max + FORM_ROOM) throw new BodyTooLargeError(max)

  const mark = Buffer.from(`\r\n--${boundary[1] ?? boundary[2]}`)
  let name = ''
  let bytes = 0
  let beside = 0
  // The first boundary has no line end before it.
  let held: Buffer = Buffer.from('\r\n')
  let at = 'between' as 'between' | 'head' | 'file' | 'after'
  let file = undefined as Awaited<ReturnType<typeof open>> | undefined
  let whole = false

  const take = async (piece: Buffer) => {
    bytes += piece.length
    if (bytes > max) throw new BodyTooLargeError(max)
    for (let done = 0; done < piece.length;) done += (await file!.write(piece, done)).bytesWritten
  }
  /** Goes on in what is held as far as it can; false when it needs more of the body. */
  const step = async (): Promise<boolean> => {
    if (at === 'head') {
      const end = held.indexOf(HEAD_END)
      if (end === -1) return false
      const named = fileNameOf(held.subarray(0, end).toString('utf8'))
      held = held.subarray(end + HEAD_END.length)
      at = named === undefined ? 'between' : 'file'
      if (named === undefined) return true
      name = named
      file = await open(path, 'wx', 0o600)
      return true
    }
    const end = at === 'after' ? -1 : held.indexOf(mark)
    // Without the mark, all but what may be its beginning is the part's.
    const part = held.subarray(0, end !== -1 ? end : Math.max(0, held.length - mark.length + 1))
    if (at === 'file') await take(part)
    else beside += part.length
    held = held.subarray(end !== -1 ? end + mark.length : part.length)
    if (end === -1) return false
    at = at === 'file' ? 'after' : 'head'
    return true
  }

  try {
    // To the end of the body, past the file too: an answer to a body left unread reaches the sender as a broken connection.
    for await (const piece of request.body as unknown as AsyncIterable<Uint8Array>) {
      held = Buffer.concat([held, piece])
      while (await step()) { /* the next part of what is held */ }
      if (beside > FORM_ROOM || (at === 'head' && held.length > PART_HEAD_MAX)) return null
    }
    whole = at === 'after'
    return whole ? { name, bytes } : null
  } finally {
    await file?.close()
    if (file && !whole) await rm(path, { force: true })
  }
}

/** The file's name in a part's head, or undefined for a part that is no file. */
function fileNameOf(head: string): string | undefined {
  const line = head.split('\r\n').find(l => /^content-disposition:/i.test(l)) ?? ''
  const said = /;\s*filename="((?:[^"\\]|\\.)*)"/i.exec(line) ?? /;\s*filename=([^\s;]+)/i.exec(line)
  return said?.[1]
}
