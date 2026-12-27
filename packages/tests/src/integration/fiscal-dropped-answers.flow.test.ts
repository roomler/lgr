import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import type { Elysia } from 'elysia'
import { getPrinter, unregisterPrinter } from 'fiscal/fiscal-device.service'
import { buildTremolFrame } from 'fiscal/tremol'
import { logger } from 'services/logger'
import { handleClose, handleMessage } from '../../../api/src/websocket/fiscal-bridge'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { forgetDevices, tillApp, tillWorld } from '../helpers/till-world'

/**
 * #1664: a page or a till's shell drops the answer of another command itself, so the server never sees it. What was dropped is said beside the
 * command's own answer and stands in the server's log, or a device that gives wrong numbers back looks in that log like one that gives right ones.
 */
let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() as unknown as Elysia }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const LINE = 'Fiscal answer of another command dropped'

describe('what a till dropped stands in the server\'s log', () => {
  it('by device and command, with an answer and without one, and never what the answer said', async () => {
    const w = await tillWorld(app, { manufacturer: 'tremol' })
    unregisterPrinter(w.deviceId)
    let dropped: unknown = undefined
    let answers = true
    const ws: any = { raw: {}, close() {}, send(text: string) {
      const m = JSON.parse(text)
      if (m.type !== 'fiscal:command') return
      const f = Buffer.from(m.frame, 'base64')
      const said = answers
        ? { type: 'fiscal:response', frame: buildTremolFrame(f[2] - 0x20, f[3], '1').toString('base64') }
        : { type: 'fiscal:response:error', error: 'Serial read timeout (30s)' }
      queueMicrotask(() => handleMessage(ws, { ...said, commandId: m.commandId, dropped }))
    } }
    await handleMessage(ws, { type: 'fiscal:bridge:register', deviceNumber: 'ED123456', token: w.token, instanceId: 'tab' })
    const warned = spyOn(logger, 'warn')
    const lines = () => warned.mock.calls.filter(c => (c as unknown[])[1] === LINE).map(c => c[0] as unknown as { deviceId: string; by: string; command: string; dropped: string[] })
    try {
      const printer = getPrinter(w.deviceId)
      expect((await printer.getStatus()).connected).toBe(true)
      expect(lines()).toEqual([])
      dropped = ['21 20', '22', '?', 'Bolt', 7, '02 24 21 20', null]
      expect((await printer.getStatus()).connected).toBe(true)
      answers = false
      dropped = ['20']
      expect((await printer.getStatus()).connected).toBe(false)
      dropped = 'Bolt'
      expect((await printer.getStatus()).connected).toBe(false)
      expect(lines().map(l => [l.deviceId, l.by, l.command.slice(-2), l.dropped])).toEqual([[w.deviceId, 'till', '20', ['21 20', '22', '?']], [w.deviceId, 'till', '20', ['20']]])
    } finally {
      warned.mockRestore()
      await handleClose(ws)
    }
  }, 30_000)
})
