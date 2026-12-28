import { expect } from 'bun:test'
import { Desktop } from 'db/models'
import { askBackTurn, askTillBack } from 'services/biz/desktop/till-turn-back.service'
import { confirmTurn } from 'services/biz/desktop/till-turn-confirm.service'
import { rolloutsOf } from 'services/biz/desktop/till-turn-page.service'
import { handleDesktopMessage, handleDesktopOpen } from '../../../api/src/websocket/desktop.js'
import { V, tillCheckShop } from './till-check-shop.js'

/** FR-20.128, step 3: a shop whose tills go back because somebody asks, for the `till-turn-back*` tests. */
export const X = '1.2.2'
export const parts = { give: async () => ({ ok: true }), takeBack: async () => {} } as any
export const SELLS = { sells: async () => ({ sells: true, why: ['sale_in_hand'] }) as any }
let n = 0

/** The shop of the check's tests, its three tills on V, each with the version before kept. */
export async function backShop(app: any) {
  const w = await tillCheckShop(app)
  const { orgId } = w
  await Desktop.updateMany({ orgId }, { $set: { appVersion: V, 'lastPresence.wayBackTo': X } })
  const back = async (t: { id: string }, by = 'person', id = `press-${++n}`, over: any = {}, ctx: any = {}) =>
    askBackTurn(orgId, await w.row(t), { version: V, runs: V, back: { id, by, to: X }, ...over } as any, { ...w.ctx, ...ctx }) as Promise<any>
  const confirm = async (t: { id: string }, turn: string, ctx: any = {}, seq?: number) =>
    confirmTurn(orgId, await w.row(t), { version: V, turn, seq }, { ...w.ctx, parts, arrived: performance.now(), ...ctx }) as Promise<any>
  /** Until it runs the version before: its yes, and its first report there. */
  const goes = async (t: { id: string; token: string }, turn: string) => {
    expect(await confirm(t, turn)).toMatchObject({ answer: 'yes', turn })
    return w.report(t, { appVersion: X, turn: { step: 'started', turn, version: X } })
  }
  const asked = (t: { id: string }, version = V) => askTillBack(orgId, t.id, { version, reason: 'the till page is slow', userId: 'u1', who: 'Maria Petrova' })
  const install = async (t: { id: string }) => (await w.ask(t)).reason ?? 'yes'
  return { ...w, back, confirm, goes, asked, install, view: async () => (await rolloutsOf(orgId)).find(r => r.version === V)! }
}

const fakeWs = () => { const sent: any[] = []; const ws: any = { sent, send: (s: string) => sent.push(JSON.parse(s)), close: () => {} }; ws.raw = ws; return ws }
/** A till's own socket, signed in. */
export const connect = async (t: { token: string }) => {
  const ws = fakeWs()
  handleDesktopOpen(ws)
  await handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:auth', token: t.token }))
  return ws
}
export const asks = (ws: any) => ws.sent.filter((m: any) => m.type.startsWith('desktop:go-back'))
export const beat = (ws: any) => handleDesktopMessage(ws, JSON.stringify({ type: 'desktop:heartbeat', clientTime: new Date().toISOString() }))
