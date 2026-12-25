import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { encodeCp1251 } from 'fiscal/cp1251'
import { DatecsFiscalPrinter } from 'fiscal/datecs'
import { deviceTurn, setTurnRefusal } from 'fiscal/device-turn'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { askMemoryNumber, connectDevice, disconnectDevice, getDeviceStatus, getDeviceStatusAnew, getPrinter, refreshMemoryNumbers, registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { buildIslResponseFrame } from 'fiscal/isl-frame'
import { memoryInDiagnostics, memoryInFdNumbers } from 'fiscal/memory-number'
import { TREMOL_CMD, buildTremolFrame } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { captureRejection } from '../helpers/capture-rejection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'

/**
 * #1650: the number of a device's fiscal memory, as each driver reads it and as long as it holds. The receipts that take it:
 * `integration/fiscal-memory-number.flow.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const ID = 'memory'
const servers: Server[] = []
// The API's word on a device is read from the database, and this file has none: a file before it may have installed it.
let refusal: ReturnType<typeof setTurnRefusal> = null
beforeAll(() => { refusal = setTurnRefusal(null) })
afterAll(() => { setTurnRefusal(refusal) })
afterEach(async () => {
  unregisterPrinter(ID)
  for (const s of servers.splice(0)) s.close()
})
const settled = () => Bun.sleep(20)

describe('what an answer says (#1650)', () => {
  const says: Array<[string, string, string | undefined]> = [
    ['Eltrade, as it answers', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,44123456', '44123456'],
    ['Datecs P', 'FP-800,4.01BG 13Nov19 1015,FFFF,00000000,DT123456,02123456', '02123456'],
    ['Datecs C, the two the other way round', 'DP-25,4.01 13Nov19 1015,FFFF,00000000,02123456,DT123456', '02123456'],
    ['Daisy', '4.01 131119 1015,FFFF,0000,6,DY123456,36123456', '36123456'],
    ['the switches where the memory is left out', 'FP-800,4.01BG 13Nov19 1015,FFFF,00001000,DT123456', undefined],
    ['an empty memory after the serial', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,', undefined],
    ['zeros, a memory with no number yet', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,00000000', undefined],
    ['a number cut short', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,4412345', undefined],
    ['eight digits with no serial beside them', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001234', undefined],
    ['nothing', '', undefined],
  ]
  for (const [what, text, number] of says) it(`5Ah: ${what}`, () => { expect(memoryInDiagnostics(text)).toBe(number) })

  it('60h: the serial and the memory, and nothing that is not both', () => {
    const of = (text: string) => memoryInFdNumbers(Buffer.from(text, 'latin1'))
    expect(of('ZK123456;50123456')).toBe('50123456')
    for (const text of ['50123456', 'ZK123456', 'ZK123456;', 'ZK123456;0', 'ZK123456;00000000', 'ZK123456;50123456;1', '50123456;ZK123456', '']) expect([text, of(text)]).toEqual([text, undefined])
    expect(memoryInFdNumbers(null)).toBeUndefined()
  })
})

/** A device on a line, that says what it is asked for and counts what it was asked. */
function line(answer: (cmd: number, frame: Buffer) => Buffer | Promise<Buffer>) {
  const it = { asked: [] as number[], memory: '50123456', gone: false, exchange: async (_f: Buffer | Uint8Array): Promise<Buffer> => Buffer.alloc(0) }
  it.exchange = async (raw) => {
    const frame = Buffer.from(raw)
    it.asked.push(frame[3])
    if (it.gone) throw new Error('Serial read timeout (30s)')
    return answer(frame[3], frame)
  }
  return it
}
/** Only 60h says anything: the rest is acknowledged. */
function tremol() {
  const l: ReturnType<typeof line> = line(cmd => (cmd === TREMOL_CMD.READ_FD_NUMBERS ? buildTremolFrame(1, cmd, `ZK123456;${l.memory}`) : Buffer.from([0x06])))
  return l
}
/** A device that takes the frame the protocol has, and its 5Ah as 5Ah. */
const diagnosticsOf = (frame: Buffer, memory: string) =>
  Buffer.from(buildIslResponseFrame(frame[2], frame[3], encodeCp1251(`FP-800,4.01BG 13Nov19 1015,FFFF,00000000,DT123456,${memory}`), Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80])))

/** What the legacy Datecs frames are answered: taken. */
const taken = (frame: Buffer) => Buffer.from([0x01, 0x20, 0x20, frame[3], 0x05, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x03])
function datecs() {
  const l: ReturnType<typeof line> = line((cmd, frame) => (cmd === 0x5A ? diagnosticsOf(frame, l.memory) : taken(frame)))
  return l
}

const ON_A_BRIDGE = {
  Tremol: { make: tremol, read: TREMOL_CMD.READ_FD_NUMBERS as number, driver: (l: ReturnType<typeof line>) => new WsTremolFiscalPrinter(l.exchange as any, ID) },
  Datecs: { make: datecs, read: 0x5A, driver: (l: ReturnType<typeof line>) => new WebSocketFiscalPrinter(l.exchange as any, ID) },
}

for (const [name, d] of Object.entries(ON_A_BRIDGE)) {
  describe(`${name} on a bridge (#1650)`, () => {
    it('says it when it is asked, and its status then has it with no command more', async () => {
      const l = d.make()
      registerPrinter(ID, d.driver(l))
      expect(await askMemoryNumber(ID)).toBe(true)
      expect([l.asked, getPrinter(ID).fiscalMemoryNumber]).toEqual([[d.read], '50123456'])
      expect((await getDeviceStatus(ID)).fiscalMemoryNumber).toBe('50123456')
      expect(l.asked).toHaveLength(2)
    })

    it('a command that failed forgets it, and the device is asked again as soon as it answers one', async () => {
      const l = d.make()
      registerPrinter(ID, d.driver(l))
      await askMemoryNumber(ID)
      l.gone = true
      await captureRejection(getPrinter(ID).printSubtotal())
      expect(getPrinter(ID).fiscalMemoryNumber).toBeUndefined()
      Object.assign(l, { gone: false, memory: '50777777' })
      await getPrinter(ID).printSubtotal()
      await settled()
      expect(getPrinter(ID).fiscalMemoryNumber).toBe('50777777')
    })

    it('one that does not say it is asked once, never after each command', async () => {
      const l = d.make()
      l.memory = '00000000'
      registerPrinter(ID, d.driver(l))
      for (let i = 0; i < 3; i++) { await getPrinter(ID).printSubtotal(); await settled() }
      expect(l.asked.filter(c => c === d.read)).toHaveLength(1)
      expect(getPrinter(ID).fiscalMemoryNumber).toBeUndefined()
    })

    it('waits for its turn: nothing of it lands between two commands of a document', async () => {
      const l = d.make()
      registerPrinter(ID, d.driver(l))
      await deviceTurn(ID, async () => {
        await getPrinter(ID).printSubtotal()
        await settled()
        await getPrinter(ID).printSubtotal()
        expect(l.asked).not.toContain(d.read)
      })
      await settled()
      expect(l.asked.filter(c => c === d.read)).toHaveLength(1)
    })

    it('a memory replaced on a connection that stood: known after the refresh, and by the device\'s page', async () => {
      const l = d.make()
      registerPrinter(ID, d.driver(l))
      await askMemoryNumber(ID)
      l.memory = '50777777'
      await refreshMemoryNumbers(() => false)
      expect(getPrinter(ID).fiscalMemoryNumber).toBe('50777777')
      l.memory = '50888888'
      expect((await getDeviceStatusAnew(ID)).fiscalMemoryNumber).toBe('50888888')
      l.memory = ''
      expect((await getDeviceStatusAnew(ID)).fiscalMemoryNumber).toBeUndefined()
      expect(getPrinter(ID).fiscalMemoryNumber).toBeUndefined()
    })

    it('the page waits for no document: it shows what the device said last', async () => {
      const l = d.make()
      registerPrinter(ID, d.driver(l))
      await askMemoryNumber(ID)
      l.memory = '50777777'
      let open!: () => void
      const document = deviceTurn(ID, () => new Promise<void>(r => { open = r }))
      await settled()
      const page = getDeviceStatusAnew(ID)
      expect(await Promise.race([page.then(() => 'answered'), Bun.sleep(1000).then(() => 'waited')])).toBe('answered')
      expect((await page).fiscalMemoryNumber).toBe('50123456')
      open()
      await document
    })
  })
}

it('a Tremol answer whose checksum is wrong is no number (#1650)', async () => {
  const l = line((cmd) => { const f = buildTremolFrame(1, cmd, 'ZK123456;50123456'); f[14] ^= 1; return f })
  expect(await new WsTremolFiscalPrinter(l.exchange as any, ID).readFiscalMemoryNumber()).toBeUndefined()
})

it('a Datecs that answers 5Ah with a NAK, or with something else, did not say it (#1650)', async () => {
  for (const back of [Buffer.from([0x15]), taken(Buffer.from([1, 0x24, 0x21, 0x5A]))]) {
    const p = new WebSocketFiscalPrinter((async () => back) as any, ID)
    expect((await captureRejection(p.readFiscalMemoryNumber()) as Error)?.message).toContain('5Ah')
    expect(p.fiscalMemoryNumber).toBeUndefined()
  }
})

describe('Datecs over TCP (#1650)', () => {
  /** `silent`: it takes the connection and says nothing. */
  async function device(silent = false) {
    const at = { memory: '02123456', asked: [] as number[], silent }
    const server = createServer(socket => socket.on('data', (frame: Buffer) => {
      at.asked.push(frame[3])
      if (at.silent) return
      const answer = frame[3] === 0x5A ? diagnosticsOf(frame, at.memory) : taken(frame)
      socket.write(answer.subarray(0, 9))
      setTimeout(() => socket.write(answer.subarray(9)), 5)
    }))
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    return { at, port: (server.address() as any).port as number }
  }
  const until = async (is: () => boolean) => { for (let i = 0; i < 200 && !is(); i++) await Bun.sleep(5); expect(is()).toBe(true) }

  it('is asked as the server connects, and its connect waits for nothing', async () => {
    const { at, port } = await device()
    await connectDevice(ID, 'datecs', { type: 'tcp', tcp: { ip: '127.0.0.1', port } }, { tcpPolicy: 'loopback-test' })
    await until(() => getPrinter(ID).fiscalMemoryNumber === '02123456')
    expect(at.asked).toEqual([0x5A])
    await disconnectDevice(ID)
  })

  it('one that says nothing is given up on, and nothing is kept', async () => {
    const { port } = await device(true)
    const p = new DatecsFiscalPrinter({ type: 'tcp', tcp: { ip: '127.0.0.1', port } }, ID)
    await p.connect()
    expect(await captureRejection(p.readFiscalMemoryNumber())).toBeInstanceOf(Error)
    expect(p.fiscalMemoryNumber).toBeUndefined()
    await p.disconnect()
  }, 10_000)
})

describe('Eltrade (#1650)', () => {
  const world = () => {
    const sim = new EltradeSimulator()
    return { sim, p: new EltradeFiscalPrinter(sim.exchange, ID), reads: () => sim.executed.filter(c => c.cmd === 0x5A).length }
  }

  it('an exchange that failed forgets it, one the driver asked again included', async () => {
    const { sim, p } = world()
    await p.getStatus()
    expect(p.fiscalMemoryNumber).toBe('44123456')
    // The printer comes back on the port with another memory, and the first command meets the break on the line (#1523).
    sim.fiscalMemory = '44777777'
    sim.loseNextAnswers = 1
    expect(await p.getStatus()).toMatchObject({ connected: true, fiscalMemoryNumber: '44777777' })
    expect(p.fiscalMemoryNumber).toBe('44777777')
  })

  it('a document count that went back is another memory\'s: read again', async () => {
    const { sim, p } = world()
    await p.getStatus()
    Object.assign(sim, { fiscalMemory: '44777777', lastDocNumber: 1 })
    await p.getLastReceiptNumber()
    expect(p.fiscalMemoryNumber).toBeUndefined()
    expect((await p.getStatus()).fiscalMemoryNumber).toBe('44777777')
  })

  it('is read once, however many sales come', async () => {
    const { p, reads } = world()
    for (let i = 0; i < 5; i++) await p.getStatus()
    expect(reads()).toBe(1)
  })
})
