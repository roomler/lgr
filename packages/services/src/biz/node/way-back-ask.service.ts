/**
 * FR-20.152 (B48): the way back to the version before, asked on a server's own status page. The page's yes is one record of
 * this server (`node_state`), written with its audit entry or not at all. While it stands the API says it in its status
 * (`wayBackAsk`), the supervisor wakes the update helper for it, and the helper makes the way back `lgr-server update back`
 * makes (`packages/server/src/helper/page_ask.rs`), or says why not.
 *
 * ⚠ The ask ends here in three ways, each written down, so that what ended is never said again, whatever the clock says later:
 *  - by its name among those the helper has taken (`goBack.asksTaken` in the supervisor's status file), and a copy said after
 *    that changes nothing, since the helper knows it by its name (row 91 of `docs/architecture/updates-without-a-gap.md`);
 *  - by a person who takes it back, while the helper has not taken it up;
 *  - by itself, 60 minutes after it was asked ([`endOf`]).
 * The helper asks for it by its name right before it marks it ([`takeUpWayBack`]): what it read a minute before may have ended.
 *
 * FR-20.153 (B48 step 2): an ask from the server's page on lgrai.app, the way back or the settle, comes down the link and is the
 * same record ([`cloudAsk`]), so it ends, is taken up and is taken back as one of this page is.
 *
 * ⚠ One server may hold several organizations, and goes back for all of them: the page shows whoever asked, and why, to that
 * person's organization alone. Once the server went back, the audit log of each of them says it ([`keepWhatCame`]).
 */
import { randomUUID } from 'node:crypto'
import { uptime } from 'node:os'
import { nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { NodeState, Org, OrgHome } from 'db/models'
import { homeScope, thisNode } from 'db/home/home'
import { insertAuditEntries, systemActor } from '../audit-log.service.js'
import { tillTurnForGate } from '../desktop/till-turn-gate.service.js'
import { logger } from '../../logger/logger.js'
import { readSupervisor, supervisorFresh } from './supervisor-status.js'

export const WAY_BACK_KEY = 'wayBackAsk'

export interface WayBackAsk {
  /** Absent: the way back. A settle ends the days in which there is one: `from` is the version it settles, `to` the one before. */
  kind?: 'settle'
  /** How many ways back were made before it was asked, by what the person's page was told (row 91): one made since ends it. */
  waysBack?: number
  /** Its name: a copy of it is known by it. */
  ask: string
  orgId: string
  /** The version it goes back from, and the one the person was told it goes to. */
  from: string
  to: string
  /** The person of this server's page. ⚠ Never lgrai.app's: its id is no user's here ([`cloud`]). */
  userId?: string
  /** Asked from lgrai.app: who, by what lgrai.app says of them. */
  cloud?: { id: string; name: string; email: string }
  name: string
  reason: string
  askedAt: Date
  /** The time since the computer's start when it was asked, in ms: its age by a clock nobody sets. */
  up: number
  /** The helper asked for it, to mark it: it cannot be taken back any more. */
  takenUpAt?: Date
  /** It ended with nothing made of it. */
  ended?: { why: string; at: Date; name?: string }
  /** What the helper made of it, kept once it is over ([`keepWhatCame`]). */
  came?: Came
}

/** What came of an ask, by its code. */
interface Came { at: Date | string | null; code: string }

/** How long an ask stands. */
export const WAY_BACK_STANDS_MS = 60 * 60_000
/** How far the clock may drift from the time since the computer's start before its age is not known any more. */
const DRIFT_MS = 2 * 60_000

/** The computer's clock, and the time since its start. */
export const askClock = { now: () => Date.now(), up: () => uptime() * 1000 }

/**
 * Whether an ask has ended by itself. Its age is told twice, by the clock and by the time since the computer's start. ⚠ When the
 * two do not agree, the clock was set or the computer started again: then its age is not known, and it has ended.
 */
function endOf(ask: WayBackAsk): 'expired' | 'clock_changed' | null {
  const byClock = askClock.now() - new Date(ask.askedAt).getTime()
  const byStart = askClock.up() - ask.up
  if (byStart >= WAY_BACK_STANDS_MS) return 'expired'
  if (!(byStart >= 0 && Math.abs(byClock - byStart) <= DRIFT_MS)) return 'clock_changed'
  return byClock >= WAY_BACK_STANDS_MS ? 'expired' : null
}

/** A refusal of a press, by its code: the page has its words for each. */
export class WayBackError extends Error {
  constructor(public statusCode: 409 | 422, public code: string, message: string) {
    super(message)
  }
}

/** The ask that stands, ended first when the helper has taken it or its time is over. */
async function standing(sup: any): Promise<{ open: WayBackAsk | null; last: WayBackAsk | null }> {
  const value = ((await NodeState.findById(WAY_BACK_KEY).lean())?.value ?? {}) as { open?: WayBackAsk | null; last?: WayBackAsk | null }
  const open = value.open ?? null
  if (!open) return { open, last: value.last ?? null }
  const taken = Array.isArray(sup?.goBack?.asksTaken) && sup.goBack.asksTaken.includes(open.ask)
  const why = taken ? null : endOf(open)
  if (!taken && !why) return { open, last: value.last ?? null }
  const last: WayBackAsk = why ? { ...open, ended: { why, at: new Date(askClock.now()) } } : open
  await NodeState.updateOne({ '_id': WAY_BACK_KEY, 'value.open.ask': open.ask }, { $set: { 'value.open': null, 'value.last': last }, ...(why ? remember(open.ask, open.takenUpAt ? 'outcome_unknown' : why) : {}) })
  return { open: null, last }
}

/** The names of the asks that ended with nothing made, and why: a copy lgrai.app still says is never live again. */
const ENDED_KEPT = 20
const remember = (ask: string, code: string) => ({ $push: { 'value.ended': { $each: [{ ask, code }], $slice: -ENDED_KEPT } } })

/**
 * What the supervisor's status says the helper made of an ask, or null. ⚠ One that was taken up, whose name is kept while no
 * ask has a word any more, was made: the helper writes both at once, and only a version from before that word writes the
 * record without it. So the version gone back to ran.
 */
function heard(ask: WayBackAsk, sup: any): Came | null {
  const g = sup?.goBack
  if (g?.last?.ask === ask.ask) return { at: g.last.at ?? null, code: String(g.last.code ?? '') }
  // Never a settle, with which no server goes back.
  return ask.kind !== 'settle' && ask.takenUpAt && !g?.last && Array.isArray(g?.asksTaken) && g.asksTaken.includes(ask.ask) ? { at: ask.takenUpAt, code: 'marked' } : null
}

/**
 * What came of the last ask, kept with it once it is over: the record of the updates may lose it later. When the server went
 * back, each organization homed here gets an entry in its audit log in the same transaction: who asked, from which organization
 * and why, since the server went back for all of them. A settle that was made is said so too, for it is all of theirs. ⚠ The system's entry: the person is another organization's.
 */
async function keepWhatCame(last: WayBackAsk | null, sup: any): Promise<void> {
  // Marked, it is not made until its watch has ended.
  if (!last || last.came || sup?.goBack?.goingBack) return
  const came = heard(last, sup)
  if (!came) return
  const settled = last.kind === 'settle' && came.code === 'settled_now'
  const went = settled || (last.kind !== 'settle' && (came.code === 'marked' || came.code === 'returned'))
  const orgs = went ? await OrgHome.find(await homeScope(), { orgId: 1 }).lean() : []
  const from = went ? await Org.findOne({ _id: last.orgId }, { name: 1 }).lean() : null
  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      const { modifiedCount } = await NodeState.updateOne(
        { '_id': WAY_BACK_KEY, 'value.last.ask': last.ask, 'value.last.came': { $exists: false } },
        { $set: { 'value.last.came': came } },
        { session },
      )
      if (!modifiedCount) return
      await insertAuditEntries(orgs.map(o => ({
        orgId: String(o.orgId), actor: systemActor(settled ? 'settle' : 'way-back'), action: 'update', module: 'admin', entityType: 'server', entityId: thisNode(),
        entityName: settled ? 'the version that runs was settled' : `the server went back to the version before${came.code === 'returned' ? ', and returned by itself' : ''}`,
        changes: [
          settled ? { field: 'settled', oldValue: null, newValue: last.from } : { field: 'version', oldValue: last.from, newValue: last.to },
          { field: 'askedBy', oldValue: null, newValue: last.name },
          { field: 'askedFromOrg', oldValue: null, newValue: from?.name ?? last.orgId },
          { field: 'reason', oldValue: null, newValue: last.reason },
          ...(last.cloud ? [{ field: 'askedFrom', oldValue: null, newValue: 'lgrai.app' }] : []),
        ],
      })), session)
    })
  } finally {
    await session.endSession()
  }
}

/**
 * The helper takes the ask up, right before it marks it: false when it does not stand any more. From here on no person takes it
 * back. Asked again, its answer lost on the way, it is the same answer while the ask stands.
 */
export async function takeUpWayBack(ask: string): Promise<boolean> {
  const { open } = await standing(await readSupervisor())
  if (open?.ask !== ask) return false
  const { matchedCount } = await NodeState.updateOne({ '_id': WAY_BACK_KEY, 'value.open.ask': ask }, { $set: { 'value.open.takenUpAt': new Date(askClock.now()) } })
  return matchedCount === 1
}

/** What the API's status says of it, to the supervisor. */
export async function wayBackWord(): Promise<{ ask: string; from: string; by: string; reason: string; waysBack?: number; cloud?: true } | null> {
  if (nodeRole() !== 'master') return null
  const sup = await readSupervisor()
  const { open, last } = await standing(sup)
  // The supervisor asks every few seconds: what could not be written now is written then.
  await keepWhatCame(last, sup).catch((e: unknown) => logger.error({ err: e instanceof Error ? e.message : String(e) }, 'What came of the way back asked on the page could not be written: it is tried again'))
  return open && open.kind !== 'settle' ? { ask: open.ask, from: open.from, by: open.name, reason: open.reason, ...(open.waysBack === undefined ? {} : { waysBack: open.waysBack }), ...(open.cloud ? { cloud: true as const } : {}) } : null
}

/** The settle's own word. ⚠ Never under the way back's: a helper from before it would go back for it. */
export async function settleWord(): Promise<{ ask: string; version: string; waysBack: number; by: string } | null> {
  const open = await openAsk()
  return open?.kind === 'settle' ? { ask: open.ask, version: open.from, waysBack: open.waysBack ?? 0, by: open.name } : null
}

const openAsk = async () => (nodeRole() === 'master' ? (await standing(await readSupervisor())).open : null)

/** Why no way back can be asked now, by its code; null when one can. The supervisor's own word first: the helper judges by the same. */
async function whyNot(sup: any, now: number): Promise<string | null> {
  if (!supervisorFresh(sup, now)) return 'supervisor_silent'
  // A supervisor from before FR-20.152 says none, and would wake no helper for an ask.
  if (!sup.goBack || typeof sup.goBack !== 'object') return 'at_the_server'
  if (sup.goBack.refused) return String(sup.goBack.refused)
  if (!sup.goBack.from || !sup.goBack.to) return 'not_known'
  if (sup.update?.state === 'installing') return 'updating'
  const turn = await tillTurnForGate(now).catch(() => /* cannot say: not asked over it */ null)
  // The gate of an update waits for a till in its turn too, for 15 minutes from its install.
  if (!turn) return 'not_known'
  if (turn.held && (turn.installSecsAgo === null || turn.installSecsAgo < 15 * 60)) return 'till_turn'
  return null
}

/** What the status page shows of it, of which nothing names another organization's person. */
export async function wayBackView(orgId: string, sup: any, now = Date.now()) {
  const held = await standing(sup)
  const settling = held.open?.kind === 'settle'
  const [open, last] = [settling ? null : held.open, held.last?.kind === 'settle' ? null : held.last]
  const g = sup?.goBack ?? {}
  // What came of the last one: by the helper's word on that very ask, or by its end. ⚠ One that was taken up may have been made,
  // so its end alone never says that nothing changed.
  const ended = last?.ended && { at: last.ended.at, code: last.takenUpAt ? 'outcome_unknown' : last.ended.why }
  const came: Came | null = last && (last.came ?? heard(last, sup) ?? ended ?? null)
  const said = (a: WayBackAsk | null) => a && { from: a.from, to: a.to, askedAt: a.askedAt, ...(a.orgId === orgId ? { by: a.name, reason: a.reason } : {}) }
  return {
    from: g.from ?? null,
    to: g.to ?? null,
    by: g.by === 'handover' ? 'handover' : 'restart',
    confirmedAt: g.confirmedAt ?? null,
    refused: settling ? 'settling' : await whyNot(sup, now),
    goingBack: g.goingBack ? { left: g.goingBack.left ?? null, to: g.goingBack.to ?? null, at: g.goingBack.at ?? null } : null,
    // Its name for that person's organization alone, whose administrators may take it back.
    asked: open && { ...said(open)!, endsAt: new Date(new Date(open.askedAt).getTime() + WAY_BACK_STANDS_MS), takenUp: !!open.takenUpAt, ...(open.orgId === orgId ? { ask: open.ask } : {}) },
    last: last && came ? { ...said(last)!, ...came } : null,
  }
}

/**
 * The person's yes. One that stands already is answered, and nothing is written: a second press is the same ask, whoever
 * makes it. ⚠ `from` and `to` are what the page told the person: when the server has moved on since, the yes was to
 * something else.
 */
export async function askWayBack(
  orgId: string,
  body: { from: string; to: string; reason: string },
  by: { id: string; name: string; operatorCode?: string },
): Promise<WayBackAsk> {
  const now = new Date(askClock.now())
  const home = await OrgHome.findOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { home: 1 }).lean()
  if (home?.home !== thisNode()) throw new WayBackError(409, 'elsewhere', 'This organization is not on this server')
  const sup = await readSupervisor()
  const { open } = await standing(sup)
  if (open?.kind === 'settle') throw new WayBackError(409, 'settling', 'A settle asked from lgrai.app stands')
  if (open) return open
  const why = await whyNot(sup, now.getTime())
  if (why) throw new WayBackError(409, why, 'This server cannot go back to the version before now')
  if (body.from !== sup.goBack.from || body.to !== sup.goBack.to) throw new WayBackError(409, 'other_version', 'Another version runs on this server now')
  const reason = body.reason.trim()
  if (!reason) throw new WayBackError(422, 'reason_required', 'Say why the server goes back')

  const ask: WayBackAsk = { ask: randomUUID(), orgId, from: body.from, to: body.to, userId: by.id, name: by.name, reason, askedAt: now, up: askClock.up(), ...(Number.isSafeInteger(sup.goBack.waysBack) ? { waysBack: sup.goBack.waysBack } : {}) }
  if (await write(ask, { userId: by.id, operatorCode: by.operatorCode })) return ask
  const first = (await standing(sup)).open
  if (!first) throw new WayBackError(409, 'under_way', 'A way back is under way already')
  if (first.kind === 'settle') throw new WayBackError(409, 'settling', 'A settle asked from lgrai.app stands')
  return first
}

type Who = { userId: string; operatorCode?: string } | { cloud: NonNullable<WayBackAsk['cloud']> }

/** Who, for the audit log. ⚠ A person of lgrai.app by what it says of them: their id is never written as if it were a user's here. */
const actorOf = (who: Who) => ('cloud' in who
  ? { by: { actor: { kind: 'system' as const, name: 'lgrai.app' } }, asked: [{ field: 'askedFrom', oldValue: null, newValue: 'lgrai.app' }, { field: 'askedBy', oldValue: null, newValue: [who.cloud.name, who.cloud.email, who.cloud.id && `lgrai.app ${who.cloud.id}`].filter(Boolean).join(', ') }] }
  : { by: who, asked: [] })

/** Its record is there before a write that looks at it: two first presses at once would else both insert it. */
const madeRecord = () => NodeState.updateOne({ _id: WAY_BACK_KEY }, { $setOnInsert: { value: { open: null, last: null } } }, { upsert: true })

/** The ask and its audit entry, or neither. False: another stands, or this one has ended. ⚠ Both in the write's own filter: what was
 * read before it may be past, and an ask that ended is never opened by its late copy. */
async function write(ask: WayBackAsk, who: Who): Promise<boolean> {
  await madeRecord()
  const { by, asked } = actorOf(who)
  return await inOne(async session => {
    const { modifiedCount } = await NodeState.updateOne({ '_id': WAY_BACK_KEY, 'value.open': null, 'value.ended.ask': { $ne: ask.ask } }, { $set: { 'value.open': ask } }, { session })
    if (!modifiedCount) return false
    await insertAuditEntries([{
      orgId: ask.orgId, ...by, action: 'update', module: 'admin', entityType: 'server', entityId: thisNode(),
      entityName: ask.kind === 'settle' ? 'settle the version that runs' : 'way back to the version before',
      changes: [
        ask.kind === 'settle' ? { field: 'settleAsked', oldValue: null, newValue: ask.from } : { field: 'version', oldValue: ask.from, newValue: ask.to },
        { field: 'reason', oldValue: null, newValue: ask.reason }, ...asked,
      ],
    }], session)
    return true
  })
}

async function inOne(work: (session: mongoose.ClientSession) => Promise<boolean>): Promise<boolean> {
  const session = await mongoose.startSession()
  try {
    return await session.withTransaction(() => work(session))
  } finally {
    await session.endSession()
  }
}

/**
 * A person takes the ask back: one of the organization that asked, and only the ask the page showed. ⚠ Not once the helper has
 * taken it up: what is said to have been taken back is never made. A second press finds it taken back, and writes nothing.
 */
export async function takeBackWayBack(orgId: string, ask: string, by: { id: string; name: string; operatorCode?: string }): Promise<void> {
  const { open, last } = await standing(await readSupervisor())
  if (last?.ask === ask && last.orgId === orgId && last.ended?.why === 'taken_back') return
  if (open?.ask !== ask || open.orgId !== orgId) throw new WayBackError(409, 'no_ask', 'This ask does not stand any more')
  // Another press was first, or the helper.
  if (!(await takeBack(open, by.name, { userId: by.id, operatorCode: by.operatorCode })) && (await standing(null)).last?.ask !== ask) throw new WayBackError(409, 'taken_up', 'The server has taken the way back up already')
}

/** False: the helper has taken it up, or another press was first. */
async function takeBack(open: WayBackAsk, name: string, who: Who, why = ''): Promise<boolean> {
  const ended: WayBackAsk = { ...open, ended: { why: 'taken_back', at: new Date(askClock.now()), name } }
  const { by, asked } = actorOf(who)
  return await inOne(async session => {
    const { modifiedCount } = await NodeState.updateOne(
      { '_id': WAY_BACK_KEY, 'value.open.ask': open.ask, 'value.open.takenUpAt': { $exists: false } },
      { $set: { 'value.open': null, 'value.last': ended }, ...remember(open.ask, 'taken_back') },
      { session },
    )
    if (!modifiedCount) return false
    await insertAuditEntries([{
      orgId: open.orgId, ...by, action: 'update', module: 'admin', entityType: 'server', entityId: thisNode(),
      entityName: open.kind === 'settle' ? 'settle the version that runs, taken back' : 'way back to the version before, taken back',
      changes: [open.kind === 'settle' ? { field: 'settleAsked', oldValue: open.from, newValue: null } : { field: 'version', oldValue: open.to, newValue: open.from }, ...asked, ...(why ? [{ field: 'reason', oldValue: null, newValue: why }] : [])],
    }], session)
    return true
  })
}

/** What this server says up the link of an ask of lgrai.app. `waits`: not begun for what `code` says, and it is judged again. */
export interface CloudAnswer { ask: string; state: 'stands' | 'waits' | 'taken' | 'ended'; code?: string }

/** Of the moment: the ask is not refused for it, and lgrai.app says it again while it stands there. */
const PASSES = new Set(['supervisor_silent', 'not_known', 'updating', 'till_turn'])
const VERSION = /^\d[\w.+-]{0,39}$/
const text = (v: unknown, most: number) => (typeof v === 'string' ? v.replace(/\p{Cc}/gu, ' ').trim().slice(0, most) : '')

/**
 * FR-20.153: an ask lgrai.app says down the link, at each connection and look until this server's word ends it. ⚠ `ageMs` is its
 * age by lgrai.app's own clock: this computer's may be hours off. One that ended here stays ended, whatever age a later copy names.
 */
export async function cloudAsk(frame: any): Promise<CloudAnswer | null> {
  // Another copy, its taking back or the server's own page wrote in between: it is judged again by what stands now.
  for (let look = 0; look < 5; look++) {
    const answer = await judgeCloudAsk(frame)
    if (answer !== 'moved') return answer
  }
  return { ask: frame.ask, state: 'waits', code: 'under_way' }
}

async function judgeCloudAsk(frame: any): Promise<CloudAnswer | null | 'moved'> {
  const ask: string | null = typeof frame?.ask === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(frame.ask) ? frame.ask : null
  const orgId: string | null = typeof frame?.orgId === 'string' && /^[0-9a-f]{24}$/.test(frame.orgId) ? frame.orgId : null
  const settle = frame?.kind === 'settle'
  if (nodeRole() !== 'master' || !ask || !orgId || !(settle || frame?.kind === 'way-back') || !VERSION.test(frame.from) || !(settle || VERSION.test(frame.to))) return null
  const sup = await readSupervisor()
  const { open, last } = await standing(sup)
  if (sup?.goBack?.asksTaken?.includes?.(ask)) return { ask, state: 'taken', ...(sup.goBack.last?.ask === ask ? { code: String(sup.goBack.last.code) } : {}) }
  if (open?.ask === ask) {
    if (!frame.takeBack || open.takenUpAt) return { ask, state: 'stands', ...(open.takenUpAt ? { code: 'taken_up' } : {}) }
    const who = personOf(frame.takeBack)
    if (await takeBack(open, who.name, { cloud: who }, text(frame.takeBack.reason, 200))) return { ask, state: 'ended', code: 'taken_back' }
    return 'moved'
  }
  if (last?.ask === ask && (last.came || !last.ended)) return { ask, state: 'taken', ...(last.came ? { code: last.came.code } : {}) }
  const before = ((await NodeState.findById(WAY_BACK_KEY).lean())?.value as { ended?: Array<{ ask: string; code: string }> } | undefined)?.ended?.find(e => e.ask === ask)?.code
  if (before) return { ask, state: 'ended', code: before }
  // ⚠ Ended only while it is not open, in the one write: a copy may have opened it since it was read, and that one is taken back.
  const end = async (code: string): Promise<CloudAnswer | 'moved'> => {
    await madeRecord()
    const { modifiedCount } = await NodeState.updateOne({ '_id': WAY_BACK_KEY, 'value.open.ask': { $ne: ask }, 'value.ended.ask': { $ne: ask } }, remember(ask, code))
    return modifiedCount ? { ask, state: 'ended', code } : 'moved'
  }
  if (frame.takeBack) return await end('taken_back')
  const age = Number(frame.ageMs)
  if (!(age >= 0 && age < WAY_BACK_STANDS_MS)) return await end('expired')
  const home = await OrgHome.findOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { home: 1 }).lean()
  if (home?.home !== thisNode()) return await end('elsewhere')
  if (open) return await end(open.kind === 'settle' ? 'settling' : 'under_way')
  const why = await whyNot(sup, askClock.now())
  // A settle needs no version before that reads the data: only that there are days to end, which the helper judges.
  const refused = settle && (why === 'not_whole' || why === 'cannot_read' || why === 'nothing_before') ? null : why
  if (refused) return PASSES.has(refused) ? { ask, state: 'waits', code: refused } : await end(refused)
  if (frame.from !== sup.goBack.from || (!settle && frame.to !== sup.goBack.to)) return await end('other_version')
  // Row 91: one asked before a way back does nothing after it, nor after the return from it. ⚠ A way back that names no count is of a
  // lgrai.app from before it did: judged by its name and version alone. A settle always names it.
  const now = Number(sup.goBack.waysBack ?? 0)
  const waysBack = Number.isSafeInteger(frame.waysBack) ? Number(frame.waysBack) : settle ? -1 : now
  if (waysBack !== now) return await end('went_back_since')
  const cloud = personOf(frame.by)
  const it: WayBackAsk = {
    ask, orgId, from: frame.from, to: text(frame.to, 40), cloud, name: cloud.name, reason: text(frame.reason, 200), askedAt: new Date(askClock.now() - age), up: askClock.up() - age,
    waysBack, ...(settle ? { kind: 'settle' } : {}),
  }
  return (await write(it, { cloud })) ? { ask, state: 'stands' } : 'moved'
}

/** A person as lgrai.app names them: words, never an account of this server. */
const personOf = (v: any) => ({ id: text(v?.id, 40), name: text(v?.name, 80) || text(v?.email, 80) || 'lgrai.app', email: text(v?.email, 200) })
