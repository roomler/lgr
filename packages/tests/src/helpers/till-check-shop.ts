import { expect } from 'bun:test'
import { Desktop, DesktopRollout } from 'db/models'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { askTurn, legacyManifestTurn, takeTurnWord, type TurnCtx } from 'services/biz/desktop/till-turn.service'
import { normalizeUpdateCheck, takeUpdateCheck } from 'services/biz/desktop/till-turn-check.service'
import { createTestFiscalDevice, createTestOrg, createTestWarehouse } from './factories.js'

/** FR-20.128: a shop whose tills say their check after an update, for the `till-turn-check*` tests. */
export const V = '1.2.3'

export const ok = { result: 'passed' }
export const CHECKS: Record<string, any> = {
  proven: { page: ok, bridge: ok, printer: ok },
  back: { page: ok, bridge: { result: 'failed' }, printer: { result: 'not_made' } },
  printer_owed: { page: ok, bridge: ok, printer: { result: 'not_made', reason: 'silent_before' } },
  held: { page: { result: 'not_made', reason: 'server_changed' }, bridge: ok, printer: ok },
}
let n = 0
export const check = (outcome: string, over: Record<string, unknown> = {}) =>
  ({ id: `c-${++n}`, version: V, from: '1.2.2', at: '2026-12-26T10:00:00Z', outcome, checks: CHECKS[outcome], ...over })

/** Two tills with a device each (A, B) and one without (C), all on 1.2.2. */
export async function tillCheckShop(app: any) {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const wh = await createTestWarehouse(org._id)
  const till = async (name: string, withDevice: boolean) => {
    const device = withDevice ? await createTestFiscalDevice(org._id, wh._id, { name, deviceNumber: `ED-${name}`, manufacturer: 'eltrade', connectionType: 'desktop' } as any) : null
    const d = await Desktop.create({
      orgId: org._id, name, installationId: `i-${name}-${++n}`, machineId: `m-${name}`, publicKey: 'x'.repeat(60), status: 'active',
      appVersion: '1.2.2', fiscalDeviceIds: device ? [device._id] : [], lastSeenAt: new Date(),
    })
    return { id: String(d._id), deviceId: String(device?._id), token: signDesktopToken({ desktopId: String(d._id), orgId, keyEpoch: 1 }).token }
  }
  const [a, b, c] = [await till('A', true), await till('B', true), await till('C', false)]
  const row = async (t: { id: string }): Promise<any> => Desktop.findOne({ _id: t.id, orgId }).lean()
  const ctx: TurnCtx = { offer: { version: V, minVersion: null }, cloud: false, serverOnTrial: async () => false, sells: async () => ({ sells: false, why: [] }) as any }
  const ask = async (t: { id: string }) => askTurn(orgId, await row(t), { version: V, wayBack: true, runs: '1.2.2' }, ctx) as Promise<any>
  const word = async (t: { id: string }, w: any) => takeTurnWord(orgId, await row(t), { version: V, ...w })
  const said = async (t: { id: string }, c: any) => takeUpdateCheck(orgId, await row(t), normalizeUpdateCheck(c)!)
  const record = async (): Promise<any> => DesktopRollout.findOne({ orgId, version: V }).lean()
  /** Installed under a turn, up to `started`. The turn's name. */
  const installed = async (t: { id: string }, upTo: 'installing' | 'started' = 'started'): Promise<string> => {
    const yes = await ask(t)
    expect(yes.answer).toBe('yes')
    await DesktopRollout.updateOne({ orgId, version: V }, { $set: { 'turn.step': 'confirmed', 'turn.sealed': true, 'turn.refusing': true, 'turn.confirmedAt': new Date() } })
    expect((await word(t, { step: 'installing', turn: yes.turn })).ack).toBe(true)
    if (upTo === 'started') expect((await word(t, { step: 'started', turn: yes.turn })).acted).toBe(true)
    await Desktop.updateOne({ _id: t.id, orgId }, { $set: { appVersion: V } })
    return yes.turn
  }
  const report = async (t: { token: string }, body: any) => {
    const res = await app.handle(new Request('http://localhost/api/desktop/v1/self', { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.token}` }, body: JSON.stringify(body) }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  /** Served the version by its manifest, as a shell from before the turn, and reported under it. */
  const legacy = async (t: { id: string; token: string }) => {
    expect(await legacyManifestTurn(orgId, await row(t), ctx.offer!, '1.2.2')).toBe('serve')
    expect((await report(t, { appVersion: V, seq: 1 })).status).toBe(200)
  }
  return { orgId, a, b, c, row, ctx, ask, word, said, record, installed, report, legacy }
}
