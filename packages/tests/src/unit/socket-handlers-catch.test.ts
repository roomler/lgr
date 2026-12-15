import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * roomler/lgr#1222: a socket's handler catches what it awaits. A rejection a handler lets go (`void handler()`) is
 * unhandled, and it ends the API process, every socket with it: the desktop heartbeat's refused write did, at each move
 * of an organisation out of its master. So every `open`, `message` and `close` of a socket endpoint in the API catches
 * what it calls (`.catch`), and none voids a promise.
 */

const API = join(import.meta.dir, '../../../api/src')
const HANDLER_VOIDS = /^\s*(open|message|close)\s*\([^)]*\)\s*\{\s*void\s/

describe('a socket handler never lets a rejection go (#1222)', () => {
  it('no open, message or close handler of the API voids a promise', () => {
    const files = (readdirSync(API, { recursive: true }) as string[]).filter(f => f.endsWith('.ts'))
    const voided = files.flatMap(f =>
      readFileSync(join(API, f), 'utf8').split(/\r?\n/).flatMap((line, i) => (HANDLER_VOIDS.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : [])),
    )
    expect(voided).toEqual([])
  })

  it('finds a voided handler when there is one', () => {
    expect(HANDLER_VOIDS.test('    message(ws: any, message: any) { void handleUplinkMessage(ws, message) },')).toBe(true)
    expect(HANDLER_VOIDS.test('    close(ws: any) { handleUplinkClose(ws).catch((err: unknown) => logger.error({ err }, \'x\')) },')).toBe(false)
  })
})
