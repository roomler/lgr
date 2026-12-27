import { buildFrame } from 'fiscal/datecs'
import { buildTremolFrame } from 'fiscal/tremol'
import { formatDeviceDateTime } from 'fiscal/zoned-time'
import { handleClose, handleMessage } from '../../../api/src/websocket/fiscal-bridge'
import { EltradeSimulator } from './eltrade-simulator'

export type Man = 'eltrade' | 'tremol' | 'datecs' | 'daisy'
/** A command as the till got it: `cmd` is the frame's own byte (a Datecs's and a Daisy's is 0x20 over the command). */
export type Command = { cmd: number; probe?: boolean; prints?: boolean; protocol?: string; timeoutMs?: number }

const open: any[] = []
export async function closeWires(): Promise<void> {
  for (const ws of open.splice(0)) await handleClose(ws)
}
/** A Datecs's clock (3Eh) says a time; every other command is answered with four numbers. */
const dated = (cmd: number) => (cmd === 0x3E ? formatDeviceDateTime(new Date()) : null)

/** The other end of the wire. `answer`: what each command waits for, and whether it is answered at all. */
export function wire(manufacturer: Man, answer: (c: Command, n: number) => Promise<unknown> | unknown = () => true) {
  const sim = new EltradeSimulator()
  const commands: Command[] = []
  const sent: any[] = []
  let line: Promise<unknown> = Promise.resolve()
  const ws: any = { raw: {}, close() {}, commands, sent, sim }
  const carry = async (m: any) => {
    const frame = Buffer.from(m.frame, 'base64')
    const c: Command = { cmd: frame[3], probe: m.probe, prints: m.prints, protocol: m.protocol, timeoutMs: m.timeoutMs }
    commands.push(c)
    try {
      const said = await answer(c, commands.length)
      if (said === false) throw new Error('the device did not answer within 30000 ms')
      if (typeof said === 'string') throw new Error(said)
      const back = manufacturer === 'eltrade' ? Buffer.from(await sim.exchange(frame))
        : manufacturer === 'tremol' ? buildTremolFrame(frame[2] - 0x20, frame[3], c.cmd === 0x68 ? formatDeviceDateTime(new Date()).replace(' ', ';') : '1') : buildFrame(frame[2] - 0x20, c.cmd - 0x20, dated(c.cmd - 0x20) ?? '12,1,1,1')
      await handleMessage(ws, { type: 'fiscal:response', commandId: m.commandId, frame: back.toString('base64') })
    } catch (e: any) {
      await handleMessage(ws, { type: 'fiscal:response:error', commandId: m.commandId, error: e.message })
    }
  }
  ws.send = (text: string) => {
    const m = JSON.parse(text)
    sent.push(m)
    if (m.type === 'fiscal:command') line = line.then(() => carry(m))
  }
  ws.info = () => sent.filter(m => m.type === 'fiscal:bridge:info')
  open.push(ws)
  return ws
}
