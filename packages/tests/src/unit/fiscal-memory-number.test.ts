import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { currentRequest, runInRequest } from 'db/home/request-context'
import { deviceTurn, giveYesPart, setTurnOpener, setTurnRefusal, takeYesPartBack } from 'fiscal/device-turn'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { parseEltradeDiagnostics } from 'fiscal/eltrade-diagnostics'
import { askMemoryNumber, connectDevice, disconnectDevice, getDeviceStatusAnew, getPrinter, refreshMemoryNumbers, registerPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { captureRejection } from '../helpers/capture-rejection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'

/**
 * #1650: the number of an Eltrade's fiscal memory, as its driver reads it and as long as it holds, and who asks for it when.
 * The receipts that take it, and the makes LGR asks nothing: `integration/fiscal-memory-number.flow.test.ts`.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const ID = 'memory'
const OTHER = 'memory-2'
const READ = 0x5A
const servers: Server[] = []
const realSetTimeout = globalThis.setTimeout
// The API's word on a device is read from the database, and this file has none: a file before it may have installed it.
let refusal: ReturnType<typeof setTurnRefusal> = null
beforeAll(() => { refusal = setTurnRefusal(null) })
afterAll(() => { setTurnRefusal(refusal) })
afterEach(() => {
  globalThis.setTimeout = realSetTimeout
  unregisterPrinter(ID)
  unregisterPrinter(OTHER)
  for (const s of servers.splice(0)) s.close()
})
const settled = () => Bun.sleep(20)
/** A wait of a second or more takes a hundredth of it. */
const hurry = () => {
  globalThis.setTimeout = ((fn: any, ms = 0, ...a: any[]) => realSetTimeout(fn, ms >= 1000 ? ms / 100 : ms, ...a)) as unknown as typeof setTimeout
}

/** `silent`: what the relay says of a 5Ah that the device ignores, while it answers everything else. */
function world(id = ID) {
  const sim = new EltradeSimulator()
  const it = { sim, p: new EltradeFiscalPrinter(sim.exchange, id), sent: 0, silent: '', reads: () => sim.executed.filter(c => c.cmd === READ).length }
  sim.beforeCommand = (cmd) => {
    if (cmd !== READ) return
    it.sent++
    if (it.silent) throw new Error(it.silent)
  }
  registerPrinter(id, it.p)
  return it
}
const PAGE = 'Serial read timeout — no answer from the device'
const SHELL = 'the device did not answer within 2500 ms'
const TCP = 'Fiscal device timeout (no answer within 2500 ms)'
const UNP = 'ED123456-0001-0000001'

describe('what an answer says (#1650)', () => {
  const says: Array<[string, string, string | undefined]> = [
    ['as an A3 answers', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,44123456', '44123456'],
    ['as the protocol writes it', 'FP1000KL,1.02 13Nov19 1015,FFFF,00000000,ED654321,44654321', '44654321'],
    ['the memory left out: never the switches', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456', undefined],
    ['an empty memory after the serial', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,', undefined],
    ['zeros, a memory with no number yet', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,00000000', undefined],
    ['a number cut short', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001000,ED123456,4412345', undefined],
    ['eight digits with no serial before them', 'ELTRADE A3 KL,BG,1.02 13Nov19 1015,21A4,00001234', undefined],
    ['nothing', '', undefined],
  ]
  for (const [what, text, number] of says) it(what, () => { expect(parseEltradeDiagnostics(text).fiscalMemoryNumber).toBe(number) })
})

describe('how long the driver keeps it (#1650)', () => {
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

  it('an ask that comes to nothing leaves none: it forgets before it asks', async () => {
    const w = world()
    expect([await askMemoryNumber(ID), w.p.fiscalMemoryNumber]).toEqual([true, '44123456'])
    w.sim.nakNext = 3 // refused: the exchange itself did not fail
    expect([await askMemoryNumber(ID), w.p.fiscalMemoryNumber]).toEqual([false, undefined])
  })
})

describe('an Eltrade that answers everything but 5Ah (#1650)', () => {
  for (const [relay, words] of Object.entries({ 'a page': PAGE, 'a till\'s shell': SHELL, TCP })) {
    it(`through ${relay}: one sale waits for it, and none after`, async () => {
      const w = world()
      w.silent = words
      const sale = async () => {
        w.sent = 0
        expect((await getPrinter(ID).getStatus()).connected).toBe(true)
        await getPrinter(ID).openFiscalReceipt('0001', 'Каса', UNP)
        await getPrinter(ID).cancelFiscalReceipt()
        await settled()
        return w.sent
      }
      expect([await sale(), await sale(), await sale()]).toEqual([3, 0, 0])
    })
  }

  it('is asked again once another command failed too, and once it says it, it is kept', async () => {
    const w = world()
    w.silent = PAGE
    await w.p.getStatus()
    w.silent = ''
    expect((await w.p.getStatus()).fiscalMemoryNumber).toBeUndefined()
    w.sim.loseNextAnswers = 1
    expect((await w.p.getStatus()).fiscalMemoryNumber).toBe('44123456')
  })

  it('the refresh asks it all the same, and what it says then is on the sales after', async () => {
    const w = world()
    w.silent = PAGE
    await w.p.getStatus()
    await refreshMemoryNumbers(() => false)
    expect(w.sent).toBe(6)
    // Asked in vain, and still none of the documents' business.
    await w.p.getStatus()
    expect(w.sent).toBe(6)
    w.silent = ''
    await refreshMemoryNumbers(() => false)
    expect((await w.p.getStatus()).fiscalMemoryNumber).toBe('44123456')
  })

  it('one that said it once is not taken for one that cannot: after a lost answer the next document has it again', async () => {
    const w = world()
    expect((await w.p.getStatus()).fiscalMemoryNumber).toBe('44123456')
    w.silent = PAGE
    await refreshMemoryNumbers(() => false)
    expect(w.p.fiscalMemoryNumber).toBeUndefined()
    w.silent = ''
    expect((await w.p.getStatus()).fiscalMemoryNumber).toBe('44123456')
  })

  it('asked by the refresh first: the sale after does not wait for it again', async () => {
    const w = world()
    w.silent = PAGE
    await refreshMemoryNumbers(() => false)
    await w.p.getStatus()
    expect(w.sent).toBe(3)
  })

  it('one that said nothing at all to the refresh, in a menu or off, is asked by the next document', async () => {
    const w = world()
    await w.p.getStatus()
    w.sim.silent = true
    await refreshMemoryNumbers(() => false)
    expect(w.p.fiscalMemoryNumber).toBeUndefined()
    w.sim.silent = false
    expect((await w.p.getStatus()).fiscalMemoryNumber).toBe('44123456')
  })

  it('a line that went away at 5Ah is not a device that ignores it: the same sale asks again', async () => {
    const w = world()
    w.silent = 'Fiscal bridge disconnected'
    await w.p.getStatus()
    w.silent = ''
    await w.p.openFiscalReceipt('0001', 'Каса', UNP)
    expect(w.p.fiscalMemoryNumber).toBe('44123456')
  })

  it('a storno cannot go without it, and asks for it whatever came before', async () => {
    const w = world()
    w.silent = PAGE
    await w.p.getStatus()
    w.silent = ''
    w.sim.cash = 100
    await w.p.printStornoReceipt('0001', 'Каса', UNP, '0000101', new Date('2026-07-15T08:00:00Z'), UNP, 'customer_return', [{ name: 'Болт', quantity: 1, price: 5, vatGroup: 'Б' }], { type: 'cash', amount: 5 })
    expect(w.sim.receipts.at(-1)!.header[3]).toBe('44123456')
  })
})

describe('who asks, and when (#1650)', () => {
  it('a server\'s connect, which waits for nothing: a turn of its own, once the connect\'s is over', async () => {
    const sim = new EltradeSimulator()
    const server = createServer(socket => socket.on('data', async (f: Buffer) => { socket.write(await sim.exchange(f)) }))
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as any).port as number
    // As the Connect of the device's page: the open is in the device's turn, and the turn may go to a document next.
    await deviceTurn(ID, async () => {
      await connectDevice(ID, 'eltrade', { type: 'tcp', tcp: { ip: '127.0.0.1', port } }, { tcpPolicy: 'loopback-test' })
      await Bun.sleep(100)
      expect(sim.frames).toBe(0)
    }, { printsNothing: true })
    for (let i = 0; i < 200 && !getPrinter(ID).fiscalMemoryNumber; i++) await Bun.sleep(5)
    expect([getPrinter(ID).fiscalMemoryNumber, sim.executed.filter(c => c.cmd === READ).length]).toEqual(['44123456', 1])
    await disconnectDevice(ID)
  })

  it('waits for the document that is printing, and lands in none', async () => {
    const w = world()
    let asked!: Promise<boolean>
    await deviceTurn(ID, async () => {
      asked = askMemoryNumber(ID)
      await settled()
      expect(w.sent).toBe(0)
    })
    expect([await asked, w.sent]).toEqual([true, 1])
  })

  it('prints nothing on its way: no owed Z goes before it, and a till\'s update does not refuse it', async () => {
    const w = world()
    let opened = 0
    setTurnOpener(async () => { opened++ })
    giveYesPart(ID, 'update', false)
    try {
      expect([await askMemoryNumber(ID), w.p.fiscalMemoryNumber, opened]).toEqual([true, '44123456', 0])
    } finally {
      setTurnOpener(null)
      takeYesPartBack(ID, 'update')
    }
  })

  it('belongs to no request: it may outlive the one that set it going', async () => {
    const w = world()
    const seen: unknown[] = []
    w.sim.beforeCommand = () => { seen.push(currentRequest()) }
    await runInRequest({ readOnly: true, route: 'GET /x', listedWriter: false }, () => askMemoryNumber(ID))
    expect(seen.length).toBeGreaterThan(0)
    expect(new Set(seen)).toEqual(new Set([null]))
  })

  it('a memory replaced on a connection that stood: known after the refresh, and by the device\'s page', async () => {
    const { sim, p } = world()
    await askMemoryNumber(ID)
    sim.fiscalMemory = '44777777'
    await refreshMemoryNumbers(() => false)
    expect(p.fiscalMemoryNumber).toBe('44777777')
    sim.fiscalMemory = '44888888'
    expect((await getDeviceStatusAnew(ID)).fiscalMemoryNumber).toBe('44888888')
    sim.fiscalMemory = ''
    expect((await getDeviceStatusAnew(ID)).fiscalMemoryNumber).toBeUndefined()
    expect(p.fiscalMemoryNumber).toBeUndefined()
  })

  it('the refresh leaves the rest when the process stops, and one busy device does not hold the others up', async () => {
    const [w, other] = [world(), world(OTHER)]
    await refreshMemoryNumbers(() => true)
    expect([w.sent, other.sent]).toEqual([0, 0])
    hurry()
    let open!: () => void
    const document = deviceTurn(ID, () => new Promise<void>(r => { open = r }))
    const done = refreshMemoryNumbers(() => false)
    expect(await Promise.race([done.then(() => 'done'), Bun.sleep(1500).then(() => 'waits')])).toBe('done')
    expect([w.sent, other.sent]).toEqual([0, 1])
    open()
    await document
  })

  it('the page waits for no document: it shows what the device said last', async () => {
    const { sim } = world()
    await askMemoryNumber(ID)
    sim.fiscalMemory = '44777777'
    let open!: () => void
    const document = deviceTurn(ID, () => new Promise<void>(r => { open = r }))
    await settled()
    const page = getDeviceStatusAnew(ID)
    expect(await Promise.race([page.then(() => 'answered'), Bun.sleep(1000).then(() => 'waited')])).toBe('answered')
    expect((await page).fiscalMemoryNumber).toBe('44123456')
    open()
    await document
  })

  it('the page\'s wait has an end: a device that takes its time over 5Ah is shown as it was read', async () => {
    const w = world()
    await askMemoryNumber(ID)
    let answer!: () => void
    w.sim.beforeCommand = cmd => (cmd === READ ? new Promise<void>(r => { answer = r }) : undefined)
    hurry() // 5 s take 50 ms
    const page = getDeviceStatusAnew(ID)
    expect(await Promise.race([page.then(() => 'answered'), Bun.sleep(900).then(() => 'waited')])).toBe('answered')
    expect(await page).toMatchObject({ connected: true, fiscalMemoryNumber: '44123456' })
    answer()
    await settled()
  })

  it('a device that is off is not asked by the page, nor one that is not here', async () => {
    const w = world()
    w.sim.silent = true
    expect((await getDeviceStatusAnew(ID)).connected).toBe(false)
    w.sim.silent = false
    expect(w.sim.frames).toBe(3) // the status alone, which goes out three times
    unregisterPrinter(ID)
    expect((await getDeviceStatusAnew(ID)).connected).toBe(false)
    expect(await askMemoryNumber(ID)).toBe(false)
    expect(await captureRejection(refreshMemoryNumbers(() => false))).toBeNull()
  })
})
