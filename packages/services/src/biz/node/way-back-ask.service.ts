/**
 * FR-20.152 (B48): the way back to the version before, asked on a server's own status page. The page's yes is one record of
 * this server (`node_state`), written with its audit entry or not at all. While it stands the API says it in its status
 * (`wayBackAsk`), the supervisor wakes the update helper for it, and the helper makes the way back `lgr-server update back`
 * makes (`packages/server/src/helper/page_ask.rs`), or says why not.
 *
 * ⚠ The ask ends here only by its name among those the helper has taken (`goBack.asksTaken` in the supervisor's status file):
 * never by its age, a restart, or the version that runs. Ended sooner, it might never be made; said longer, the helper knows
 * the copy by its name and does nothing (row 91 of `docs/architecture/updates-without-a-gap.md`).
 *
 * ⚠ One server may hold several organizations, and goes back for all of them: whoever asked, and why, is shown to that
 * person's organization alone.
 */
import { randomUUID } from 'node:crypto'
import { nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { NodeState, OrgHome } from 'db/models'
import { thisNode } from 'db/home/home'
import { insertAuditEntries } from '../audit-log.service.js'
import { tillTurnForGate } from '../desktop/till-turn-gate.service.js'
import { readSupervisor, supervisorFresh } from './supervisor-status.js'

export const WAY_BACK_KEY = 'wayBackAsk'

export interface WayBackAsk {
  /** Its name: a copy of it is known by it. */
  ask: string
  orgId: string
  /** The version it goes back from, and the one the person was told it goes to. */
  from: string
  to: string
  userId: string
  name: string
  reason: string
  askedAt: Date
}

/** A refusal of a press, by its code: the page has its words for each. */
export class WayBackError extends Error {
  constructor(public statusCode: 409 | 422, public code: string, message: string) {
    super(message)
  }
}

/** The ask that stands, ended first when the helper has taken it. */
async function standing(sup: any): Promise<{ open: WayBackAsk | null; last: WayBackAsk | null }> {
  const value = ((await NodeState.findById(WAY_BACK_KEY).lean())?.value ?? {}) as { open?: WayBackAsk | null; last?: WayBackAsk | null }
  const open = value.open ?? null
  const taken = sup?.goBack?.asksTaken
  if (!open || !Array.isArray(taken) || !taken.includes(open.ask)) return { open, last: value.last ?? null }
  await NodeState.updateOne({ '_id': WAY_BACK_KEY, 'value.open.ask': open.ask }, { $set: { 'value.open': null, 'value.last': open } })
  return { open: null, last: open }
}

/** What the API's status says of it, to the supervisor. */
export async function wayBackWord(): Promise<{ ask: string; from: string; by: string; reason: string } | null> {
  if (nodeRole() !== 'master') return null
  const { open } = await standing(await readSupervisor())
  return open && { ask: open.ask, from: open.from, by: open.name, reason: open.reason }
}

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
  const { open, last } = await standing(sup)
  const g = sup?.goBack ?? {}
  const said = (a: WayBackAsk | null) => a && { from: a.from, to: a.to, askedAt: a.askedAt, ...(a.orgId === orgId ? { by: a.name, reason: a.reason } : {}) }
  return {
    from: g.from ?? null,
    to: g.to ?? null,
    by: g.by === 'handover' ? 'handover' : 'restart',
    confirmedAt: g.confirmedAt ?? null,
    refused: await whyNot(sup, now),
    goingBack: g.goingBack ? { left: g.goingBack.left ?? null, to: g.goingBack.to ?? null, at: g.goingBack.at ?? null } : null,
    asked: said(open),
    // What came of the last one, by the helper's word on that very ask.
    last: last && g.last?.ask === last.ask ? { ...said(last)!, at: g.last.at ?? null, code: String(g.last.code ?? '') } : null,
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
  now = new Date(),
): Promise<WayBackAsk> {
  const home = await OrgHome.findOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { home: 1 }).lean()
  if (home?.home !== thisNode()) throw new WayBackError(409, 'elsewhere', 'This organization is not on this server')
  const sup = await readSupervisor()
  const { open } = await standing(sup)
  if (open) return open
  const why = await whyNot(sup, now.getTime())
  if (why) throw new WayBackError(409, why, 'This server cannot go back to the version before now')
  if (body.from !== sup.goBack.from || body.to !== sup.goBack.to) throw new WayBackError(409, 'other_version', 'Another version runs on this server now')
  const reason = body.reason.trim()
  if (!reason) throw new WayBackError(422, 'reason_required', 'Say why the server goes back')

  const ask: WayBackAsk = { ask: randomUUID(), orgId, from: body.from, to: body.to, userId: by.id, name: by.name, reason, askedAt: now }
  // Its record is there before the transaction: two first presses at once would else both insert it.
  await NodeState.updateOne({ _id: WAY_BACK_KEY }, { $setOnInsert: { value: { open: null, last: null } } }, { upsert: true })
  const session = await mongoose.startSession()
  try {
    const mine = await session.withTransaction(async () => {
      const { modifiedCount } = await NodeState.updateOne({ '_id': WAY_BACK_KEY, 'value.open': null }, { $set: { 'value.open': ask } }, { session })
      if (!modifiedCount) return false
      await insertAuditEntries([{
        orgId, userId: by.id, operatorCode: by.operatorCode, action: 'update', module: 'admin',
        entityType: 'server', entityId: thisNode(), entityName: 'way back to the version before',
        changes: [{ field: 'version', oldValue: ask.from, newValue: ask.to }, { field: 'reason', oldValue: null, newValue: reason }],
      }], session)
      return true
    })
    if (mine) return ask
  } finally {
    await session.endSession()
  }
  const first = (await standing(sup)).open
  if (!first) throw new WayBackError(409, 'under_way', 'A way back is under way already')
  return first
}
