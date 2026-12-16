import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * roomler/lgr#1222: a socket's handler catches what it awaits. A rejection a handler lets go (`void handler()`) is
 * unhandled, and it ends the API process, every socket with it: the desktop heartbeat's refused write did, at each move
 * of an organisation out of its master. So every `open`, `message` and `close` of a socket endpoint in the API catches
 * what it calls (`.catch`), and none voids a promise.
 *
 * ⚠ Each handler is read whole, over every line it spans, from the object `app.ws` is given (inline, or a `const` of the
 * same file). A call of a function that returns a promise (declared `async`, or `: Promise<…>`) and does not end in
 * `.catch(` lets its rejection go as `void` does. A first version read one line at a time and looked only for `void`:
 * a handler over three lines, or a bare call, passed it.
 * ⚠ Only a catch that logs counts: its argument is an arrow whose whole body is one `logger.error` or `logger.warn`.
 * Any `.catch(` passed a second version, and a catch that rethrows lets the rejection go again.
 */

const API = join(import.meta.dir, '../../../api/src')
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'new'])

/** Past the string that opens at `i`: the index of its closing quote. */
function stringEnd(src: string, i: number): number {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++
    else if (src[j] === src[i]) return j
  }
  return src.length
}

/** The index of the bracket that closes the one at `at` (`{` or `(`), past strings and comments; -1 when none does. */
function closing(src: string, at: number): number {
  const open = src[at]
  const close = open === '{' ? '}' : ')'
  let depth = 0
  for (let i = at; i < src.length; i++) {
    const c = src[i]
    if (c === '"' || c === "'" || c === '`') i = stringEnd(src, i)
    else if (c === '/' && src[i + 1] === '/') i = src.indexOf('\n', i) < 0 ? src.length : src.indexOf('\n', i)
    else if (c === '/' && src[i + 1] === '*') i = src.indexOf('*/', i + 2) + 1
    else if (c === open) depth++
    else if (c === close && --depth === 0) return i
  }
  return -1
}

/** The handler object of each `app.ws(` in `src`: the object given inline, or the `const` it names in the same file. */
function handlerObjects(src: string): string[] {
  const objects: string[] = []
  for (const m of src.matchAll(/\bapp\.ws\s*\(/g)) {
    const start = m.index! + m[0].length - 1
    const args = src.slice(start + 1, closing(src, start))
    const inline = args.indexOf('{', args.indexOf(','))
    const named = /,\s*([A-Za-z_$][\w$]*)\s*,?\s*$/.exec(args)?.[1]
    const at = inline >= 0 ? start + 1 + inline : named ? src.search(new RegExp(`\\b(?:const|let)\\s+${named}\\b[^=]*=\\s*\\{`)) : -1
    const brace = at < 0 ? -1 : src.indexOf('{', inline >= 0 ? at : src.indexOf('=', at))
    objects.push(brace < 0 ? '' : src.slice(brace, closing(src, brace) + 1))
  }
  return objects
}

/** Each `open`, `message` and `close` of a handler object, whole: as a method, or as a property's function. */
function handlers(object: string): Array<{ name: string; body: string }> {
  const found: Array<{ name: string; body: string }> = []
  const head = /(?<![\w$.])(open|message|close)\s*(?::\s*(?:async\s*)?(?:function\s*)?)?\([^)]*\)\s*(?::\s*[\w<>[\]| ]+)?(?:=>\s*)?\{/g
  for (const m of object.matchAll(head)) {
    const brace = m.index! + m[0].length - 1
    found.push({ name: m[1], body: object.slice(brace + 1, closing(object, brace)) })
  }
  return found
}

/** The functions of these sources that return a promise: declared `async`, or with a `Promise<…>` return type. */
function promiseFunctions(sources: string[]): Set<string> {
  const names = new Set<string>()
  const declared = /async\s+function\s+([A-Za-z_$][\w$]*)|function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*:\s*Promise<|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*async\b/g
  for (const src of sources) for (const m of src.matchAll(declared)) names.add(m[1] ?? m[2] ?? m[3])
  return names
}

/**
 * Whether a `.catch(`'s argument, the text between its brackets, logs what it catches and does nothing else: an arrow
 * whose whole body is one call of `logger.error` or `logger.warn`. A catch that rethrows, or one that swallows the
 * rejection silently, is no catch that logs.
 */
function logs(argument: string): boolean {
  const head = /^\s*(?:\(\s*[A-Za-z_$][\w$]*(?:\s*:\s*[\w$]+)?\s*\)|[A-Za-z_$][\w$]*)\s*=>\s*logger\.(?:error|warn)\s*\(/.exec(argument)
  if (!head) return false
  const end = closing(argument, head[0].length - 1)
  return end > 0 && argument.slice(end + 1).trim() === ''
}

/**
 * What lets a rejection go in one handler's body: a `void`, a call of a promise's function that is not caught, or one
 * caught by a `.catch` that does not log it (it rethrows, and the rejection is unhandled again, or it says nothing).
 */
function faults(body: string, promises: Set<string>): string[] {
  const found: string[] = []
  if (/\bvoid\s/.test(body)) found.push('voids a promise')
  for (const m of body.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (KEYWORDS.has(m[1]) || !promises.has(m[1])) continue
    const end = closing(body, m.index! + m[0].length - 1)
    const caught = end < 0 ? null : /^\s*\??\.catch\(/.exec(body.slice(end + 1))
    if (!caught) {
      found.push(`calls ${m[1]}() without .catch`)
      continue
    }
    const open = end + caught[0].length
    if (!logs(body.slice(open + 1, closing(body, open)))) found.push(`calls ${m[1]}() with a .catch that does not log`)
  }
  return found
}

/** Every fault of every socket handler in these files, `file: handler: fault`, and how many handlers were read. */
function socketHandlerFaults(files: Record<string, string>): { faults: string[]; read: number; endpoints: number } {
  const promises = promiseFunctions(Object.values(files))
  const out = { faults: [] as string[], read: 0, endpoints: 0 }
  for (const [file, src] of Object.entries(files)) {
    for (const object of handlerObjects(src)) {
      out.endpoints++
      const found = handlers(object)
      if (!found.length) out.faults.push(`${file}: an app.ws whose handlers could not be read`)
      for (const h of found) {
        out.read++
        for (const f of faults(h.body, promises)) out.faults.push(`${file}: ${h.name}: ${f}`)
      }
    }
  }
  return out
}

describe('a socket handler never lets a rejection go (#1222)', () => {
  it('no open, message or close handler of the API voids a promise or leaves one uncaught', () => {
    const files = Object.fromEntries(
      (readdirSync(API, { recursive: true }) as string[]).filter(f => f.endsWith('.ts')).map(f => [f.replaceAll('\\', '/'), readFileSync(join(API, f), 'utf8')]),
    )
    const found = socketHandlerFaults(files)
    expect(found.faults).toEqual([])
    // The desktop, fiscal bridge, uplink and tasks sockets, three handlers each: none skipped unread.
    expect(found.endpoints).toBeGreaterThanOrEqual(4)
    expect(found.read).toBeGreaterThanOrEqual(12)
  })

  it('finds a voided promise in a handler over several lines, and a bare call, in an inline or a named handler object', () => {
    const declared = 'export async function handleMessage(ws: any, raw: any) {}\r\nexport function handleClose(ws: any): Promise<void> { return Promise.resolve() }\r\n'
    const voided = "app.ws('/ws/fiscal-bridge', {\r\n  message(ws: any, message: any) {\r\n    void handleMessage(ws, message)\r\n  },\r\n})\r\n"
    const bare = "app.ws(PATH, {\r\n    message(ws: any, message: any) { handleMessage(ws, message) },\r\n})\r\n"
    const named = "export const sockets = {\n  close(ws: any) { handleClose(ws) },\n}\napp.ws('/ws/desktop', sockets)\n"
    const caught = "app.ws(PATH, {\n  open(ws: any) { handleOpen(ws) },\n  message(ws, message: any) {\n    handleMessage(ws, message).catch((err: unknown) => logger.error({ err }, 'a message failed (it said \"no\")'))\n  },\n  close(ws: any) { handleClose(ws)?.catch(e => logger.warn({ error: e?.message }, 'a close failed')) },\n})\n"
    expect(socketHandlerFaults({ 'a.ts': declared + voided }).faults).toEqual(['a.ts: message: voids a promise', 'a.ts: message: calls handleMessage() without .catch'])
    expect(socketHandlerFaults({ 'a.ts': declared + bare }).faults).toEqual(['a.ts: message: calls handleMessage() without .catch'])
    expect(socketHandlerFaults({ 'a.ts': declared + named }).faults).toEqual(['a.ts: close: calls handleClose() without .catch'])
    expect(socketHandlerFaults({ 'a.ts': declared + caught })).toEqual({ faults: [], read: 3, endpoints: 1 })
  })

  it('finds a .catch that rethrows, or says nothing, or does more than log', () => {
    const declared = 'export async function handleMessage(ws: any, raw: any) {}\r\n'
    const handler = (c: string) => `app.ws(PATH, {\r\n  message(ws: any, message: any) { handleMessage(ws, message).catch(${c}) },\r\n})\r\n`
    const fault = ['a.ts: message: calls handleMessage() with a .catch that does not log']
    for (const c of [
      '(err: unknown) => { throw err }',
      '(err: unknown) => Promise.reject(err)',
      '() => {}',
      '(err: unknown) => { logger.error({ err }, "a message failed"); throw err }',
      "(err: unknown) => logger.error({ err }, 'a message failed') || Promise.reject(err)",
      'rethrow',
    ]) expect(socketHandlerFaults({ 'a.ts': declared + handler(c) }).faults).toEqual(fault)
    expect(socketHandlerFaults({ 'a.ts': declared + handler("(err: unknown) => logger.error({ err }, 'a message failed')") }).faults).toEqual([])
  })
})
