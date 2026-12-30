/**
 * FR-20.153 (B48 step 2): the way back to the version before, and the settle that ends the days in which there is one, asked on
 * lgrai.app's page of an org's server. The yes is one record of the server's row (`ServerNode.serverAsk`), global's own. It goes
 * down the link (`websocket/uplink.ts#sayServerAsk`) at each connection and each look until the server's word has ended it; there
 * it becomes the record of the server's own page (`way-back-ask.service.ts#cloudAsk`), which judges it again.
 *
 * ⚠ An ask is for a server that runs the org alone (its home), by a person of that org with `servers.manage`: the route's
 * `:orgId` is the session's own organization, so a sys-admin of the platform presses for no customer's server.
 * ⚠ It ends here after 60 minutes too, by this clock, and what ended is written so: a clock set back brings none back.
 * ⚠ A server whose health says no `goBack` (0.1.18 and before, and one gone back to such a version) ignores the message: nothing
 * is asked of it, and the page names the command. By that word, never by a list of versions.
 */
import { randomUUID } from 'node:crypto'
import { config, nodeRole } from 'config'
import { OrgHome, ServerNode } from 'db/models'
import { recordAuditEntry } from '../audit-log.service.js'
import { meetsMinimum } from '../desktop/version.js'
import { WAY_BACK_STANDS_MS, WayBackError } from './way-back-ask.service.js'

export type AskKind = 'way-back' | 'settle'
interface Person { id: string; name: string; email: string }

export interface CloudServerAsk {
  ask: string
  kind: AskKind
  orgId: string
  from: string
  to: string
  /** Of a settle: how many ways back the server had told of when it was asked (row 91). */
  waysBack?: number
  by: Person
  reason: string
  askedAt: Date
  /** Its audit entry is written: only then is it said to the server. */
  ready?: boolean
  /** It was said to the server: only its own word tells then whether it began. */
  said?: boolean
  takeBack?: Person & { at: Date }
  /** The server's last word on it. */
  heard?: { state: string; code?: string; at: Date }
  /** It is over: by the server's word, or here after its 60 minutes. */
  ended?: { why: string; at: Date }
}

/** This clock: the tests' handle. */
export const cloudAskClock = { now: () => Date.now() }

const ageOf = (a: CloudServerAsk) => cloudAskClock.now() - new Date(a.askedAt).getTime()

/** The version it goes back to has run since it was asked. */
const ranAfter = (n: any, a: CloudServerAsk) => a.kind === 'way-back' && n.health?.versions?.app === a.to && new Date(n.health.at).getTime() > new Date(a.askedAt).getTime()

/** How the ask is over, by the server's health or by its age; null while it stands. */
function overBy(n: any, a: CloudServerAsk): string | null {
  const h = n.health
  if (h?.goBack?.last?.ask === a.ask) return 'taken'
  if (ranAfter(n, a)) return 'taken'
  const age = ageOf(a)
  // ⚠ Never "nothing was changed" of one the server may have begun: its answer may be lost with the link.
  return age >= WAY_BACK_STANDS_MS ? (a.said ? 'outcome_unknown' : 'expired') : age < -2 * 60_000 ? 'clock_changed' : null
}

/** The node's ask that stands and its last one, ended first when it is over. */
async function standing(n: any): Promise<{ open: CloudServerAsk | null; last: CloudServerAsk | null }> {
  const open: CloudServerAsk | null = n.serverAsk?.open ?? null
  const last: CloudServerAsk | null = n.serverAsk?.last ?? null
  const why = open && overBy(n, open)
  if (!open || !why) return { open, last }
  return { open: null, last: await end(String(n._id), open, why) }
}

async function end(nodeId: string, a: CloudServerAsk, why: string): Promise<CloudServerAsk> {
  const last = { ...a, ended: { why, at: new Date(cloudAskClock.now()) } }
  await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': a.ask }, { $set: { 'serverAsk.open': null, 'serverAsk.last': last } })
  return last
}

/** Why no ask of this kind can be made of the server, by its code; null when one can. By what the server last said. */
function whyNot(n: any, kind: AskKind): string | null {
  const g = n.health?.goBack
  if (n.cloneAlarm?.at) return 'clone'
  if (!n.health) return 'not_known'
  if (!g || !meetsMinimum(n.health.versions?.app, config.node.minMasterVersion)) return 'at_the_server'
  if (n.health.update?.state === 'installing') return 'updating'
  if (kind === 'settle') {
    if (g.refused && g.refused !== 'not_whole' && g.refused !== 'cannot_read') return g.refused
    return g.from && g.confirmedAt ? null : 'not_confirmed'
  }
  return g.refused ?? (g.from && g.to ? null : 'not_known')
}

/** What the page shows of one server, for one of its orgs: the shape of the server's own page (`wayBackView`), and the settle. */
export async function cloudAskView(orgId: string, n: any) {
  const { open, last } = await standing(n)
  const g = n.health?.goBack ?? {}
  const said = (a: CloudServerAsk) => ({ kind: a.kind, from: a.from, to: a.to, askedAt: a.askedAt, ...(a.orgId === orgId ? { by: a.by.name, reason: a.reason } : {}) })
  const came = (a: CloudServerAsk) => {
    if (g.last?.ask === a.ask) return String(g.last.code)
    if (a.ended!.why === 'outcome_unknown' && ranAfter(n, a)) return 'marked'
    if (a.ended!.why === 'never_known') return 'outcome_unknown'
    if (a.ended!.why !== 'taken') return a.ended!.why
    return a.heard?.code ?? (a.kind === 'way-back' && n.health?.versions?.app === a.to ? 'marked' : 'taken')
  }
  return {
    from: g.from ?? null, to: g.to ?? null, by: g.by === 'handover' ? 'handover' : 'restart', confirmedAt: g.confirmedAt ?? null,
    refused: whyNot(n, 'way-back'), settleRefused: whyNot(n, 'settle'),
    goingBack: g.goingBack ? { left: g.goingBack.left ?? null, to: g.goingBack.to ?? null, at: g.goingBack.at ?? null } : null,
    asked: open && {
      ...said(open), endsAt: new Date(new Date(open.askedAt).getTime() + WAY_BACK_STANDS_MS), takenUp: open.heard?.code === 'taken_up',
      heard: open.heard ? { state: open.heard.state, code: open.heard.code ?? null } : null, takingBack: !!open.takeBack, ...(open.orgId === orgId ? { ask: open.ask } : {}),
    },
    last: last && { ...said(last), at: last.ended!.at, code: came(last) },
  }
}

const NOT_HERE = () => new WayBackError(409, 'elsewhere', 'This organization is not on this server')

/** The org's own server, that writes the org: not one it is only registered on, never one of another org. Null: no such server. */
async function nodeOf(orgId: string, nodeId: string): Promise<any> {
  const n = await ServerNode.findOne({ _id: nodeId, orgIds: orgId, status: 'active' }).lean()
  if (!n) return null
  const home = await OrgHome.findOne({ orgId }, { home: 1 }).lean()
  if (home?.home !== nodeId) throw NOT_HERE()
  return n
}

type By = Person & { operatorCode?: string }

/** A person's yes. One of its kind that stands is answered, and nothing is written. Null: no such server of this org. */
export async function askServer(orgId: string, nodeId: string, body: { kind: AskKind; from: string; to: string; reason: string }, by: By): Promise<CloudServerAsk | null> {
  if (nodeRole() !== 'global') return null
  const n = await nodeOf(orgId, nodeId)
  if (!n) return null
  const { open } = await standing(n)
  if (open) {
    if (open.kind === body.kind) return open
    throw new WayBackError(409, open.kind === 'settle' ? 'settling' : 'under_way', 'Another ask stands for this server')
  }
  const why = whyNot(n, body.kind)
  if (why) throw new WayBackError(409, why, 'This server cannot be asked for it now')
  const g = n.health.goBack
  if (body.from !== g.from || (body.kind === 'way-back' && body.to !== g.to)) throw new WayBackError(409, 'other_version', 'Another version runs on this server now')
  const reason = body.reason.trim()
  if (!reason) throw new WayBackError(422, 'reason_required', 'Say why')
  const it: CloudServerAsk = {
    ask: randomUUID(), kind: body.kind, orgId, from: body.from, to: body.to, by: { id: by.id, name: by.name, email: by.email }, reason, askedAt: new Date(cloudAskClock.now()),
    ...(body.kind === 'settle' ? { waysBack: Number(g.waysBack ?? 0) } : {}),
  }
  const { modifiedCount } = await ServerNode.updateOne({ '_id': nodeId, 'orgIds': orgId, 'serverAsk.open': null }, { $set: { 'serverAsk.open': it } })
  if (!modifiedCount) throw new WayBackError(409, 'under_way', 'Another ask stands for this server')
  // ⚠ No ask without its entry: it is said to the server only once that is written.
  const field = body.kind === 'settle' ? { field: 'settled', oldValue: null, newValue: it.from } : { field: 'version', oldValue: it.from, newValue: it.to }
  if (!(await audit(orgId, n, by, body.kind === 'settle' ? 'settle the version that runs' : 'way back to the version before', [field, { field: 'reason', oldValue: null, newValue: reason }]))) {
    await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': it.ask }, { $set: { 'serverAsk.open': null } })
    throw new Error('The ask could not be recorded in the audit log, so it was not made')
  }
  await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': it.ask }, { $set: { 'serverAsk.open.ready': true } })
  return it
}

async function audit(orgId: string, n: any, by: By, what: string, changes: Array<{ field: string; oldValue: unknown; newValue: unknown }>): Promise<boolean> {
  return await recordAuditEntry(
    { orgId, userId: by.id, operatorCode: by.operatorCode, action: 'update', module: 'admin', entityType: 'node', entityId: String(n._id), entityName: `${n.name}: ${what}`, changes },
    { keepOnGlobal: true },
  )
}

/**
 * A person takes it back. ⚠ It has not ended with that: the server may have it already, so it is said down the link too, and the
 * page says "taking back" until the server's word. One the server never heard of ends there before it begins. False: no such server.
 */
export async function takeBackServerAsk(orgId: string, nodeId: string, ask: string, by: By): Promise<boolean> {
  if (nodeRole() !== 'global') return false
  const n = await nodeOf(orgId, nodeId)
  if (!n) return false
  const { open, last } = await standing(n)
  if (last?.ask === ask && last.orgId === orgId && last.ended?.why === 'taken_back') return true
  if (open?.ask !== ask || open.orgId !== orgId) throw new WayBackError(409, 'no_ask', 'This ask does not stand any more')
  if (open.heard?.code === 'taken_up') throw new WayBackError(409, 'taken_up', 'The server has taken it up already')
  if (open.takeBack) return true
  const { modifiedCount } = await ServerNode.updateOne(
    { '_id': nodeId, 'serverAsk.open.ask': ask, 'serverAsk.open.takeBack': { $exists: false } },
    { $set: { 'serverAsk.open.takeBack': { id: by.id, name: by.name, email: by.email, at: new Date(cloudAskClock.now()) } } },
  )
  if (modifiedCount) await audit(orgId, n, by, open.kind === 'settle' ? 'settle the version that runs, taken back' : 'way back to the version before, taken back', [{ field: 'version', oldValue: open.to, newValue: open.from }])
  return true
}

/** The message for the server, or null when nothing stands. One that is over here with its outcome not known is said on, past its hour
 * so that the server begins nothing for it, until the server says what came of it. `ageMs`: its age by this clock, since the server's may be hours off. */
export async function serverAskFrame(nodeId: string): Promise<Record<string, unknown> | null> {
  const n: any = await ServerNode.findOne({ _id: nodeId, status: 'active' }, { serverAsk: 1, health: 1, orgIds: 1 }).lean()
  if (!n?.serverAsk) return null
  const { open: stands, last } = await standing(n)
  const open = stands?.ready ? stands : !stands && last?.ended?.why === 'outcome_unknown' ? last : null
  if (!open) return null
  if (!(n.orgIds ?? []).some((o: unknown) => String(o) === open.orgId)) {
    if (!open.ended) await end(nodeId, open, 'elsewhere')
    return null
  }
  if (!open.said) await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': open.ask }, { $set: { 'serverAsk.open.said': true } })
  return {
    t: 'server-ask', kind: open.kind, ask: open.ask, orgId: open.orgId, from: open.from, to: open.to, ageMs: Math.max(open.ended ? WAY_BACK_STANDS_MS : 0, ageOf(open)), by: open.by, reason: open.reason,
    ...(open.kind === 'settle' ? { waysBack: open.waysBack } : {}), ...(open.takeBack ? { takeBack: { id: open.takeBack.id, name: open.takeBack.name, email: open.takeBack.email } } : {}),
  }
}

/** The server's word on the ask that stands; one about any other is a late copy, and changes nothing. */
export async function serverAskHeard(nodeId: string, msg: any): Promise<void> {
  const state = ['stands', 'waits', 'taken', 'ended'].includes(msg?.state) ? String(msg.state) : null
  const code = typeof msg?.code === 'string' && /^[a-z_]{1,40}$/.test(msg.code) ? msg.code : undefined
  if (typeof msg?.ask !== 'string' || !state) return
  const heard = { state, ...(code ? { code } : {}), at: new Date(cloudAskClock.now()) }
  const n: any = await ServerNode.findOneAndUpdate({ '_id': nodeId, 'serverAsk.open.ask': msg.ask }, { $set: { 'serverAsk.open.heard': heard } }, { returnDocument: 'after', projection: { serverAsk: 1 } }).lean()
  const open = n?.serverAsk?.open
  if (state !== 'taken' && state !== 'ended') return
  const why = state === 'taken' ? 'taken' : code ?? 'not_known'
  if (open) await end(nodeId, open, why)
  // Over here before its word came. One the server itself cannot tell of is said no more.
  else await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.last.ask': msg.ask, 'serverAsk.last.ended.why': 'outcome_unknown' }, { $set: { 'serverAsk.last.heard': heard, 'serverAsk.last.ended.why': why === 'outcome_unknown' ? 'never_known' : why } })
}

/**
 * The way back a health frame shows, whichever door asked for it: the version that runs is lower than the confirmed one the
 * server said before. By the versions, so that it is seen of a server gone back to one that says no `goBack` too.
 */
export function wentBackBetween(before: any, after: any): { from: string; to: string; at: Date } | null {
  const [was, is] = [before?.versions?.app, after?.versions?.app]
  if (!was || !is || was === is || !before.goBack?.confirmedAt || before.goBack.from !== was || meetsMinimum(is, was)) return null
  return { from: was, to: is, at: after.at }
}
