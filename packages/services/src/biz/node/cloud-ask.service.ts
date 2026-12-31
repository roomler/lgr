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
 * ⚠ The right of the person who asked is read live before each saying ([`current`]). Without it the ask ends; one the server may
 * have is taken back there, by a record of its own (`withdrawn`), so that another person can ask at once.
 */
import { randomUUID } from 'node:crypto'
import { config, nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { OrgHome, ServerNode } from 'db/models'
import { holdsNow } from '../access/live.js'
import { recordAuditEntry, systemActor } from '../audit-log.service.js'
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
  /** How many ways back the server had told of when it was asked (row 91). */
  waysBack?: number
  by: Person
  reason: string
  askedAt: Date
  /** Its audit entry is written: only then is it said to the server. */
  ready?: boolean
  /** It was said to the server: only its own word tells then whether it began. */
  said?: boolean
  /** `ready`: its entry is written, in the same transaction. */
  takeBack?: Person & { at: Date; ready?: boolean }
  /** The server's last word on it. */
  heard?: { state: string; code?: string; at: Date }
  /** It is over: by the server's word, or here after its 60 minutes. */
  ended?: { why: string; at: Date }
  /** What the server's health said came of it: kept, since its next frames may tell of another ask. */
  came?: string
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
  const over = age >= WAY_BACK_STANDS_MS ? 'expired' : age < -2 * 60_000 ? 'clock_changed' : null
  return over && a.said ? 'outcome_unknown' : over
}

/** The node's ask that stands and its last one, ended first when it is over. */
async function standing(n: any): Promise<{ open: CloudServerAsk | null; last: CloudServerAsk | null }> {
  const open: CloudServerAsk | null = n.serverAsk?.open ?? null
  const last: CloudServerAsk | null = n.serverAsk?.last ?? null
  const why = open && overBy(n, open)
  if (!open || !why) return { open, last }
  const told = n.health?.goBack?.last
  const came = told?.ask === open.ask ? String(told.code) : open.came ?? (ranAfter(n, open) && open.heard?.state !== 'taken' ? 'marked' : undefined)
  return { open: null, last: await end(String(n._id), came ? { ...open, came } : open, why) }
}

async function end(nodeId: string, a: CloudServerAsk, why: string): Promise<CloudServerAsk> {
  const last = { ...a, ended: { why, at: new Date(cloudAskClock.now()) } }
  await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': a.ask }, { $set: { 'serverAsk.open': null, 'serverAsk.last': last } })
  return last
}

/** The server has begun it: it is stopped by nobody any more. */
const begun = (a: CloudServerAsk) => a.heard?.code === 'taken_up'

/**
 * The same, ended too when the person who asked has lost the right to it (ruled 2026-12-31: what a person may do is read live).
 * ⚠ One the server may have ends here, and is said on with a taking back of lgrai.app's own (`withdrawn`) until the server has
 * answered for it: one it has begun is made all the same. A right that cannot be read is thrown, and nothing is said meanwhile.
 */
async function current(n: any): Promise<{ open: CloudServerAsk | null; last: CloudServerAsk | null; withdrawn: CloudServerAsk | null }> {
  const { open, last } = await standing(n)
  const withdrawn: CloudServerAsk | null = n.serverAsk?.withdrawn ?? null
  if (!open || open.takeBack?.ready || begun(open) || (await holdsNow(open.by.id, open.orgId, 'servers.manage'))) return { open, last, withdrawn }
  const it: CloudServerAsk = { ...open, ended: { why: 'no_right', at: new Date(cloudAskClock.now()) } }
  const { modifiedCount } = await ServerNode.updateOne(
    // Said, or begun, since it was read: judged again.
    { '_id': n._id, 'serverAsk.open.ask': open.ask, 'serverAsk.open.said': open.said ? true : { $ne: true }, 'serverAsk.open.heard.code': { $ne: 'taken_up' } },
    { $set: { 'serverAsk.open': null, 'serverAsk.last': it, ...(open.said ? { 'serverAsk.withdrawn': it } : {}) } },
  )
  if (!modifiedCount) return current((await ServerNode.findById(n._id).lean()) ?? {})
  // It ends without its entry too: a failure to write it is counted, and makes no way back.
  await audit(open.orgId, n, null, `${ENTRY[open.kind]}, ended: the person who asked no longer has the right to it`, [undoneOf(open), { field: 'askedBy', oldValue: null, newValue: open.by.name }])
  return { open: null, last: it, withdrawn: open.said ? it : withdrawn }
}

/** What the audit log calls an ask, and the change that names it. */
const ENTRY: Record<AskKind, string> = { 'way-back': 'way back to the version before', 'settle': 'settle the version that runs' }
const askedOf = (a: CloudServerAsk) => (a.kind === 'settle' ? { field: 'settleAsked', oldValue: null, newValue: a.from } : { field: 'version', oldValue: a.from, newValue: a.to })
const undoneOf = (a: CloudServerAsk) => { const c = askedOf(a); return { field: c.field, oldValue: c.newValue, newValue: c.oldValue } }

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
  const { open, last, withdrawn } = await current(n)
  const g = n.health?.goBack ?? {}
  const said = (a: CloudServerAsk) => ({ kind: a.kind, from: a.from, to: a.to, askedAt: a.askedAt, ...(a.orgId === orgId ? { by: a.by.name, reason: a.reason } : {}) })
  const came = (a: CloudServerAsk) => {
    if (g.last?.ask === a.ask) return String(g.last.code)
    if (a.came) return a.came
    const why = a.ended!.why
    if (why === 'outcome_unknown' && ranAfter(n, a)) return 'marked'
    // ⚠ That the server began it is said only where the server said so: what lgrai.app wrote to the link may have reached nobody.
    if (why === 'outcome_unknown') return begun(a) || a.heard?.state === 'ended' ? why : 'may_have_begun'
    if (why === 'no_right' && withdrawn?.ask === a.ask) return begun(a) ? 'outcome_unknown' : 'no_right_unheard'
    if (why === 'never_known') return 'outcome_unknown'
    if (why !== 'taken') return why
    // Its last word of the moment ("stands", "waits") is not what came of it.
    return (a.heard?.state === 'taken' ? a.heard.code : undefined) ?? (a.kind === 'way-back' && n.health?.versions?.app === a.to ? 'marked' : 'taken')
  }
  return {
    from: g.from ?? null, to: g.to ?? null, by: g.by === 'handover' ? 'handover' : 'restart', confirmedAt: g.confirmedAt ?? null,
    refused: whyNot(n, 'way-back'), settleRefused: whyNot(n, 'settle'),
    goingBack: g.goingBack ? { left: g.goingBack.left ?? null, to: g.goingBack.to ?? null, at: g.goingBack.at ?? null } : null,
    asked: open && {
      ...said(open), endsAt: new Date(new Date(open.askedAt).getTime() + WAY_BACK_STANDS_MS), takenUp: begun(open),
      heard: open.heard ? { state: open.heard.state, code: open.heard.code ?? null } : null, takingBack: !!open.takeBack?.ready, ...(open.orgId === orgId ? { ask: open.ask } : {}),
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
  const { open } = await current(n)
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
    waysBack: Number(g.waysBack ?? 0),
  }
  const { modifiedCount } = await ServerNode.updateOne({ '_id': nodeId, 'orgIds': orgId, 'serverAsk.open': null }, { $set: { 'serverAsk.open': it } })
  if (!modifiedCount) throw new WayBackError(409, 'under_way', 'Another ask stands for this server')
  // ⚠ No ask without its entry: it is said to the server only once that is written.
  if (!(await audit(orgId, n, by, ENTRY[it.kind], [askedOf(it), { field: 'reason', oldValue: null, newValue: reason }]))) {
    await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': it.ask }, { $set: { 'serverAsk.open': null } })
    throw new Error('The ask could not be recorded in the audit log, so it was not made')
  }
  await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': it.ask }, { $set: { 'serverAsk.open.ready': true } })
  return it
}

/** `by` null: lgrai.app's own act. */
async function audit(orgId: string, n: any, by: By | null, what: string, changes: Array<{ field: string; oldValue: unknown; newValue: unknown }>, session?: mongoose.ClientSession): Promise<boolean> {
  return await recordAuditEntry(
    { orgId, ...(by ? { userId: by.id, operatorCode: by.operatorCode } : { actor: systemActor('way-back') }), action: 'update', module: 'admin', entityType: 'node', entityId: String(n._id), entityName: `${n.name}: ${what}`, changes },
    { keepOnGlobal: true, session },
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
  if (begun(open)) throw new WayBackError(409, 'taken_up', 'The server has taken it up already')
  if (open.takeBack?.ready) return true
  // ⚠ None without its entry, and one entry for two people in the same moment: in one transaction, so the second finds it taken back.
  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      const { modifiedCount } = await ServerNode.updateOne(
        { '_id': nodeId, 'serverAsk.open.ask': ask, 'serverAsk.open.takeBack.ready': { $ne: true } },
        { $set: { 'serverAsk.open.takeBack': { id: by.id, name: by.name, email: by.email, at: new Date(cloudAskClock.now()), ready: true } } },
        { session },
      )
      if (modifiedCount && !(await audit(orgId, n, by, `${ENTRY[open.kind]}, taken back`, [undoneOf(open)], session))) throw new Error('The taking back could not be recorded in the audit log, so it was not made')
    })
  } finally {
    await session.endSession()
  }
  return true
}

/** The message for the server, or null when nothing stands. One that is over here with its outcome not known is said on, past its hour
 * so that the server begins nothing for it, until the server says what came of it. ⚠ One whose person lost the right goes first and
 * alone: what is asked after it would be refused there while it stands. `ageMs`: its age by this clock, since the server's may be hours off. */
export async function serverAskFrame(nodeId: string): Promise<Record<string, unknown> | null> {
  const n: any = await ServerNode.findOne({ _id: nodeId, status: 'active' }, { name: 1, serverAsk: 1, health: 1, orgIds: 1 }).lean()
  if (!n?.serverAsk) return null
  const { open: stands, last, withdrawn } = await current(n)
  const open = withdrawn ?? (stands?.ready ? stands : !stands && last?.ended?.why === 'outcome_unknown' ? last : null)
  if (!open) return null
  if (!(n.orgIds ?? []).some((o: unknown) => String(o) === open.orgId)) {
    if (withdrawn) await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.withdrawn.ask': open.ask }, { $unset: { 'serverAsk.withdrawn': 1 } })
    else if (!open.ended) await end(nodeId, open, 'elsewhere')
    return null
  }
  // ⚠ Written before it is said, and not said when it has ended since it was read.
  if (!open.said && !(await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.open.ask': open.ask }, { $set: { 'serverAsk.open.said': true } })).matchedCount) return null
  const back = withdrawn ? { id: '', name: 'lgrai.app', email: '', reason: 'the person who asked no longer has the right to it' } : open.takeBack?.ready ? { id: open.takeBack.id, name: open.takeBack.name, email: open.takeBack.email } : null
  return {
    t: 'server-ask', kind: open.kind, ask: open.ask, orgId: open.orgId, from: open.from, to: open.to, ageMs: Math.max(open.ended ? WAY_BACK_STANDS_MS : 0, ageOf(open)), by: open.by, reason: open.reason,
    waysBack: open.waysBack, ...(back ? { takeBack: back } : {}),
  }
}

/** The server's word on the ask that stands; one about any other is a late copy, and changes nothing. True: another ask waited for
 * this word, and can be said now. */
export async function serverAskHeard(nodeId: string, msg: any): Promise<boolean> {
  const state = ['stands', 'waits', 'taken', 'ended'].includes(msg?.state) ? String(msg.state) : null
  const code = typeof msg?.code === 'string' && /^[a-z_]{1,40}$/.test(msg.code) ? msg.code : undefined
  if (typeof msg?.ask !== 'string' || !state) return false
  const heard = { state, ...(code ? { code } : {}), at: new Date(cloudAskClock.now()) }
  const why = state === 'taken' ? 'taken' : code ?? 'not_known'
  const over = state === 'taken' || state === 'ended'
  // One whose person lost the right: it ended here already, and only what the server had begun is told anew.
  const { modifiedCount } = await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.withdrawn.ask': msg.ask }, over ? { $unset: { 'serverAsk.withdrawn': 1 } } : { $set: { 'serverAsk.withdrawn.heard': heard } })
  if (modifiedCount) {
    const made = state === 'taken' ? 'taken' : why === 'outcome_unknown' ? 'never_known' : null
    await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.last.ask': msg.ask }, { $set: { 'serverAsk.last.heard': heard, ...(over && made ? { 'serverAsk.last.ended.why': made } : {}) } })
    return over
  }
  const n: any = await ServerNode.findOneAndUpdate({ '_id': nodeId, 'serverAsk.open.ask': msg.ask }, { $set: { 'serverAsk.open.heard': heard } }, { returnDocument: 'after', projection: { serverAsk: 1 } }).lean()
  const open = n?.serverAsk?.open
  if (!over) return false
  if (open) await end(nodeId, open, why)
  // Over here before its word came. One the server itself cannot tell of is said no more.
  else await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.last.ask': msg.ask, 'serverAsk.last.ended.why': 'outcome_unknown' }, { $set: { 'serverAsk.last.heard': heard, 'serverAsk.last.ended.why': why === 'outcome_unknown' ? 'never_known' : why } })
  return false
}

/**
 * The way back the server's health shows, whichever door asked for it, for as long as the version gone back to runs: by its mark,
 * which only a person's way back has; by the count of ways back; or by the versions alone, the one that runs being lower than the
 * confirmed one before it, so that it is seen of a server gone back to one that says no `goBack` too. ⚠ Never by a lower version
 * without one of them: a version that fails its watch is returned from by the server itself, which counts that too and says so
 * (`lastBack`). A server that does not say which it was raises the alarm for both. Null: none, or another version runs.
 */
export function wentBackOf(node: { health?: any; wentBack?: { from: string; to: string; at: Date } }, now: any): { from: string; to: string; at: Date } | null {
  const [was, is] = [node.health?.versions?.app, now?.versions?.app]
  if (!is) return node.wentBack ?? null
  if (node.wentBack?.to === is) return node.wentBack!
  const [before, after] = [node.health?.goBack, now.goBack]
  const mark = [after?.goingBack, before?.goingBack].find(m => m?.left && m.to === is && m.left !== is)
  if (mark) return { from: mark.left, to: is, at: now.at }
  if (!was || was === is || meetsMinimum(is, was)) return null
  const counted = before && after && after.lastBack !== 'own' && Number(after.waysBack ?? 0) > Number(before.waysBack ?? 0)
  return counted || (before?.confirmedAt && before.from === was) ? { from: was, to: is, at: now.at } : null
}

/**
 * A health frame, kept with the way back it shows. ⚠ In one write, on the health it was compared with: a process that ends between
 * two would lose the alarm for good, since the next frame shows no change any more.
 */
export async function keepHealth(nodeId: string, health: any): Promise<void> {
  for (let tries = 0; tries < 5; tries++) {
    const n: any = await ServerNode.findOne({ _id: nodeId, status: 'active' }, { health: 1, wentBack: 1 }).lean()
    if (!n) return
    const wentBack = wentBackOf(n, health)
    const { matchedCount } = await ServerNode.updateOne({ '_id': nodeId, 'status': 'active', 'health.at': n.health?.at ?? null }, wentBack ? { $set: { health, wentBack } } : { $set: { health }, $unset: { wentBack: 1 } })
    if (matchedCount) break
  }
  // What came of an ask, by its name. Said by each frame until another ask is taken, so a write that is lost is made by the next.
  const { ask, code } = health.goBack?.last ?? {}
  for (const slot of ask ? ['open', 'last'] : []) await ServerNode.updateOne({ '_id': nodeId, [`serverAsk.${slot}.ask`]: ask }, { $set: { [`serverAsk.${slot}.came`]: code } })
  // Or by the version it goes back to, which runs: the next one may be installed before anybody looks.
  const app = health.versions?.app
  if (app) await ServerNode.updateOne({ '_id': nodeId, 'serverAsk.last.kind': 'way-back', 'serverAsk.last.to': app, 'serverAsk.last.came': { $exists: false }, 'serverAsk.last.heard.state': { $ne: 'taken' }, 'serverAsk.last.ended.why': { $in: ['taken', 'outcome_unknown'] } }, { $set: { 'serverAsk.last.came': 'marked' } })
}
