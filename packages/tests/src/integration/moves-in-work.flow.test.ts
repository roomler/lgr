import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeState } from 'db/models'
import { movesInWork, PHASES_AT_REST, PHASES_IN_WORK } from 'services/biz/move/moves-in-work'
import { startControlSocket } from '../../../api/src/front/control-socket'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'

/**
 * FR-20.127 (B52, #1283): `GET /moves` on a master's control socket: whether a move of an organization is in work, by the
 * move's own record. The supervisor starts no second API and stops none beside one (`packages/server/src/handover.rs`).
 */

const SECRET = 'moves-in-work-secret'
const MOVE = join(import.meta.dir, '../../../services/src/biz/move')

describe('the moves in work, for a handover', () => {
  let dir: string
  let socket: string
  let ctl: { close: () => void }
  let read = movesInWork

  beforeAll(async () => {
    await setupTestDB()
    dir = mkdtempSync(join(tmpdir(), 'lgr-moves-'))
    socket = join(dir, 'api.sock')
    ctl = startControlSocket(socket, SECRET, {
      status: () => ({ ok: true }),
      stop: () => {},
      moves: async () => ({ inWork: await read() }),
    })
  })
  afterAll(async () => {
    ctl.close()
    rmSync(dir, { recursive: true, force: true })
    await teardownTestDB()
  })
  beforeEach(async () => {
    read = movesInWork
    await clearCollections()
  })

  /** One ask, on a connection of its own, as the supervisor makes it: its status and its body. */
  const ask = () =>
    new Promise<{ code: number; body: string }>((resolve, reject) => {
      let text = ''
      const s = connect(socket, () => s.write(`GET /moves HTTP/1.1\r\nHost: lgr-api\r\nx-lgr-front: ${SECRET}\r\nConnection: close\r\n\r\n`))
      s.on('data', d => { text += d.toString() })
      s.on('close', () => resolve({ code: Number(text.split(' ')[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) }))
      s.on('error', reject)
    })
  const record = (id: string, phase: string) => NodeState.create({ _id: id, value: { phase, at: new Date() } } as any)

  it('names each move that goes on by itself, and no other record', async () => {
    expect(await ask()).toEqual({ code: 200, body: '{"inWork":[]}' })
    await Promise.all(PHASES_AT_REST.map((p, i) => record(`move:rest${i}`, p)))
    await record('fenced-export:1', 'importing')
    expect((await ask()).body).toBe('{"inWork":[]}')
    await Promise.all(PHASES_IN_WORK.map((p, i) => record(`move:work${i}`, p)))
    expect((JSON.parse((await ask()).body).inWork as string[]).sort()).toEqual([...PHASES_IN_WORK].sort())
  })

  it('says no "none" when the records cannot be read', async () => {
    read = async () => { throw new Error('the database is away') }
    expect((await ask()).code).toBe(500)
  })

  it('knows every phase the moves are written with', () => {
    const known = new Set<string>([...PHASES_IN_WORK, ...PHASES_AT_REST])
    const written = new Set<string>()
    for (const f of readdirSync(MOVE).filter(f => /^(move-worker|take-over)\.service\.ts$/.test(f))) {
      for (const line of readFileSync(join(MOVE, f), 'utf8').split('\n')) {
        const set = line.match(/setPhase\(m\.id, (.*)/)?.[1]?.split(', {')[0]?.split(', await')[0]
        const at = set ?? line.match(/\bphase'?: ('\w+')/)?.[1]
        for (const [, phase] of at?.matchAll(/'(\w+)'/g) ?? []) if (phase) written.add(phase)
      }
    }
    expect(written.size).toBeGreaterThan(15)
    expect([...written].filter(p => !known.has(p))).toEqual([])
  })
})
