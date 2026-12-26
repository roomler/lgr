/**
 * An organisation's old copy on a server, removed on its administrator's word (FR-20, block B42). This
 * is the server's half; lgrai.app's is `old-copy.service.ts`.
 *
 * After a move back, the server the org left keeps its data as a read-only copy. The org's
 * administrator, signed in here, asks for that copy to be removed and types the org's name to say so.
 * The request is checked at once against what this server knows itself (`requestOldCopyRemoval`) and
 * written down; a tick checks it all again and asks lgrai.app where the org lives.
 *
 * The record is the `NodeState` row `old-copy:<orgId>:<requestId>`. A node row is no data of the org,
 * so no removal of the org's data touches it. Its phase is `requested`, then `confirmed` or `refused`;
 * a confirmed request is fenced and licensed (`removing`), then `removed`, or `refused` when the fence
 * finds the home row changed. A refusal is final for its request: the administrator asks again, and a
 * new request is written only once no request of the org is open.
 *
 * The removal (`oldCopyRound`) is the one destructive step, and it runs only past the fence and the
 * licence. lgrai.app hears of it only once the fence is lifted (`reportRemoval`).
 */
import { config } from 'config'
import { mongoose } from 'db/connection'
import { DesktopEnrollmentCode, DesktopEnrollmentKey, DesktopEnrollmentKeyUse, LocalCredential, NodeState, Org, OrgHome, ReplOrg } from 'db/models'
import { forgetHome, homeOf, thisNode, type OrgHomeInfo } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { callCut } from '../../scheduler/run-signal.js'
import { readNodeToken } from '../relay/outbox-worker.js'
import type { OldCopyRemovalReport, OrgHomeAnswer } from './old-copy.service.js'
import { discardMoveImport, orgHasData } from './move-bundle.js'
import { MoveError } from './move.service.js'
import { caller } from './move-worker.service.js'
import { OPEN_OLD_COPY_PHASES } from './old-copy-wait.js'

export type OldCopyPhase = 'requested' | 'confirmed' | 'refused' | 'removing' | 'removed'

/** The words of every refusal, kept on the record with its code. */
export const OLD_COPY_WORDS = {
  not_found: 'No such organization here.',
  lives_here: 'This organization lives on this server; this action removes only the copy it left when it moved away.',
  moving: 'A move or a restore holds the organization here, or its home record changed after the removal was asked for; nothing was removed.',
  fenced: "This server fenced the organization when lgrai.app's copy was promoted; an old copy left by a promotion cannot be removed in this release. Nothing was removed.",
  nothing_here: 'This server holds no data of the organization; there is nothing to remove.',
  name_differs: 'The name typed is not the name of the organization in the copy this server holds; nothing was removed.',
  already_requested: 'The removal of this copy was already asked for, and that request is not finished.',
  cloud_unreachable: 'lgrai.app could not be asked where the organization lives; nothing was removed.',
  home_not_elsewhere: 'lgrai.app does not confirm that the organization lives elsewhere and is active there; nothing was removed.',
  home_not_active: 'lgrai.app does not confirm that the organization lives elsewhere and is active there; nothing was removed.',
} as const

export type OldCopyRefusalCode = keyof typeof OLD_COPY_WORDS

/** Who asks: the signed-in user as the session names them. */
export interface OldCopyAsker {
  id: string
  iid?: string | null
  username?: string
  firstName?: string
  lastName?: string
}

export interface OldCopyRemoval {
  orgId: string
  requestId: string
  /** The org's requests here are numbered from 1, so two written at once cannot take the same number. */
  seq: number
  phase: OldCopyPhase
  /** Copied from the session when the request is written: the membership it names goes with the copy. */
  requestedBy: { userId: string; identityId: string | null; name: string; username: string }
  requestedAt: Date
  /** The name typed, trimmed and NFC-normalised: what was compared. */
  typedName: string
  /** When lgrai.app was asked, the status it answered with (null: no answer), what it said, and the epoch of this server's own home row of the org then. */
  askedAt?: Date
  status?: number | null
  answer?: OrgHomeAnswer | null
  localEpoch?: number
  decidedAt?: Date
  refusal?: { code: OldCopyRefusalCode; message: string }
  /** The licence: when the fence was set and the phase became `removing`, before anything went. */
  removingAt?: Date
  /** What went, by collection, added as each delete ran. */
  counts?: Record<string, number>
  /** How many kept imports of the org the removal ended. */
  endedImports?: number
  /** Why the last round stopped short of `removed`; the next round goes on. */
  error?: { at: Date; message: string }
  removedAt?: Date
  /** When the fence came off the home row, after the removal. */
  liftedAt?: Date
  /** When lgrai.app heard of the removal, by its own clock when its answer says so. A removed record without it: lgrai.app has not heard yet. */
  heardAt?: Date
  /** What the last report lgrai.app did not take met: when that answer was first met, its status (null: no answer) and its code. */
  reportTry?: { triedAt: Date; status: number | null; code: string | null }
  /** How many collections the report left out to stay within lgrai.app's bounds. */
  reportCut?: number
}

const PREFIX = 'old-copy:'
const OPEN: readonly OldCopyPhase[] = OPEN_OLD_COPY_PHASES
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/.test(v)
const keyOf = (orgId: string, requestId: string) => `${PREFIX}${orgId}:${requestId}`
/** The comparison a typed name gets: trimmed, NFC, then exact. The copy's name is read the same way. */
const norm = (s: unknown) => String(s ?? '').trim().normalize('NFC')

const STATUS: Partial<Record<OldCopyRefusalCode, number>> = { not_found: 404, name_differs: 422 }
const refuse = (code: OldCopyRefusalCode) => new MoveError(STATUS[code] ?? 409, code, OLD_COPY_WORDS[code])

/** This node's id when it is a server; null on lgrai.app, which keeps no old copy. */
function serverId(): string | null {
  const id = thisNode()
  return id && id !== 'global' ? id : null
}

/**
 * What this server checks itself, when the request is made and again before lgrai.app is asked: the
 * org's home row here is exactly `global` and `active`, the org has data here, and the name typed is
 * the name of the org in that data. A row this server fenced for good when lgrai.app's copy was promoted
 * refuses `fenced`; any other row that is not `global` and `active` (a move's freeze, a restore's hold)
 * refuses `moving`.
 */
export async function localRefusal(orgId: string, typed: string, here: string): Promise<{ code: OldCopyRefusalCode | null; home: OrgHomeInfo }> {
  const home = await homeOf(orgId, { fresh: true })
  if (home.home === here && home.state === 'active') return { code: 'lives_here', home }
  if (home.state === 'fenced') return { code: 'fenced', home }
  if (home.home !== 'global' || home.state !== 'active') return { code: 'moving', home }
  const db = mongoose.connection.db
  if (!db) throw new Error('the database is not connected')
  if (!(await orgHasData(db, new mongoose.mongo.ObjectId(orgId)))) return { code: 'nothing_here', home }
  const org = await Org.findById(orgId, { name: 1 }).lean()
  if (!typed || norm(org?.name) !== typed) return { code: 'name_differs', home }
  return { code: null, home }
}

/** The org's requests here, newest first. */
async function requestsOf(orgId: string): Promise<OldCopyRemoval[]> {
  const rows = await NodeState.find({ _id: { $regex: `^${PREFIX}${orgId}:` } }).lean()
  return rows
    .map(r => r.value as unknown as OldCopyRemoval)
    .filter(v => v?.phase)
    .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
}

/**
 * The org's administrator asks for the old copy here to be removed. Refused at once, with nothing
 * written, by what this server can check itself, and while another request of the org is open.
 * Otherwise the request is written in phase `requested` and answered.
 */
export async function requestOldCopyRemoval(orgId: string, typedName: string, by: OldCopyAsker): Promise<OldCopyRemoval> {
  const here = serverId()
  if (!here || !isId(orgId)) throw refuse('not_found')
  const typed = norm(typedName)
  const { code } = await localRefusal(orgId, typed, here)
  if (code) throw refuse(code)

  const mine = await requestsOf(orgId)
  if (mine.some(r => OPEN.includes(r.phase))) throw refuse('already_requested')
  const seq = (mine[0]?.seq ?? 0) + 1
  const value: OldCopyRemoval = {
    orgId,
    requestId: String(seq),
    seq,
    phase: 'requested',
    requestedBy: {
      userId: String(by.id),
      identityId: by.iid ? String(by.iid) : null,
      name: [by.firstName, by.lastName].filter(Boolean).join(' ').trim(),
      username: by.username ?? '',
    },
    requestedAt: new Date(),
    typedName: typed,
  }
  try {
    await NodeState.create({ _id: keyOf(orgId, value.requestId), value: { ...value } })
  } catch (e) {
    // Another request took the same number between the read and the write: that one is open now.
    if ((e as { code?: unknown } | null)?.code === 11000) throw refuse('already_requested')
    throw e
  }
  return value
}

/** What the org's server page shows: the open request if any, and the last finished one. */
export async function oldCopyHere(orgId: string): Promise<{ open: OldCopyRemoval | null; last: OldCopyRemoval | null }> {
  if (!serverId() || !isId(orgId)) return { open: null, last: null }
  const mine = await requestsOf(orgId)
  return { open: mine.find(r => OPEN.includes(r.phase)) ?? null, last: mine.find(r => !OPEN.includes(r.phase)) ?? null }
}

/** What the org's server page offers about the copy here. */
export type OldCopyState = 'lives_here' | 'moving' | 'fenced' | 'nothing_here' | 'removable'

/**
 * Whether the copy here can be asked away, and the name the administrator types to ask: the checks
 * `localRefusal` makes when a request is written, without the name. It reads and writes nothing else.
 * The name is the org's name in the copy, null when the copy holds none.
 */
export async function oldCopyState(orgId: string): Promise<{ state: OldCopyState; name: string | null }> {
  const here = serverId()
  if (!here || !isId(orgId)) throw refuse('not_found')
  const org = await Org.findById(orgId, { name: 1 }).lean()
  const name = norm(org?.name) || null
  // The copy's own name passes the name check, so what decides is the home row and the data.
  const { code } = await localRefusal(orgId, name ?? '', here)
  if (code === 'lives_here' || code === 'moving' || code === 'fenced' || code === 'nothing_here') return { state: code, name }
  return { state: 'removable', name }
}

/** A request as the server page shows it: these fields only, nothing internal. */
export interface OldCopyView {
  requestId: string
  phase: OldCopyPhase
  requestedAt: Date
  /** The asker's name as the session named them. */
  by: string | null
  refusal: { code: OldCopyRefusalCode; words: string } | null
  removedAt: Date | null
  /** What went, by collection, largest first. */
  documents: { name: string; count: number }[]
  heardAt: Date | null
  reportTry: { triedAt: Date; status: number | null; code: string | null } | null
  reportCut: number | null
}

/** At most this many collections are listed under `documents`. */
const VIEW_DOCUMENTS = 200

export function oldCopyView(r: OldCopyRemoval | null): OldCopyView | null {
  if (!r) return null
  const documents = Object.entries(r.counts ?? {})
    .map(([name, count]) => ({ name, count: Number(count) || 0 }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, VIEW_DOCUMENTS)
  return {
    requestId: r.requestId,
    phase: r.phase,
    requestedAt: r.requestedAt,
    by: r.requestedBy?.name || null,
    refusal: r.refusal ? { code: r.refusal.code, words: r.refusal.message } : null,
    removedAt: r.removedAt ?? null,
    documents,
    heardAt: r.heardAt ?? null,
    reportTry: r.reportTry ? { triedAt: r.reportTry.triedAt, status: r.reportTry.status, code: r.reportTry.code } : null,
    reportCut: r.reportCut ?? null,
  }
}

/** How long lgrai.app is given to say where an org lives. */
const ASK_MS = 15_000
const HOMES: readonly unknown[] = ['global', 'this', 'other']

/**
 * lgrai.app's answer, judged. It confirms only by a 200 whose body has `home`, `state` and `moving`,
 * with `home` not `this`, `state` exactly `active` and `moving` false. Anything else refuses: an answer
 * that cannot be read is `cloud_unreachable`, an earlier cloud's 404 among them.
 */
export function judgeOrgHome(status: number | null, body: unknown): { answer: OrgHomeAnswer | null; code: OldCopyRefusalCode | null } {
  const b = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if (status !== 200 || !HOMES.includes(b.home) || typeof b.state !== 'string' || typeof b.moving !== 'boolean') return { answer: null, code: 'cloud_unreachable' }
  const answer: OrgHomeAnswer = {
    orgId: String(b.orgId ?? ''),
    name: String(b.name ?? ''),
    home: b.home as OrgHomeAnswer['home'],
    state: b.state as OrgHomeAnswer['state'],
    epoch: Number(b.epoch ?? 0),
    moving: b.moving === true,
  }
  if (answer.home === 'this') return { answer, code: 'home_not_elsewhere' }
  if (answer.moving) return { answer, code: 'moving' }
  if (answer.state !== 'active') return { answer, code: 'home_not_active' }
  return { answer, code: null }
}

/** Asks lgrai.app where the org lives. A network error, a timeout or a body that is not JSON is no answer (status null). */
async function askHome(orgId: string, now: Date, fetchImpl: typeof fetch): Promise<{ asked: boolean; status: number | null; body: unknown }> {
  const token = readNodeToken(config.outbox.tokenFile, now.getTime())
  if (!token) return { asked: false, status: null, body: null }
  try {
    const res = await caller(token, fetchImpl)(`/api/node/v1/org-home?orgId=${orgId}`, {}, ASK_MS)
    return { asked: true, status: res.status, body: res.status === 200 ? await res.json() : null }
  } catch (err) {
    // #1283: cut for a handover is no answer of lgrai.app's: undecided, the request stays for the next tick.
    if (callCut()) throw err
    logger.warn({ orgId, err: String(err) }, 'Old copy: lgrai.app could not be asked where the organisation lives')
    return { asked: true, status: null, body: null }
  }
}

interface Verdict {
  code: OldCopyRefusalCode | null
  localEpoch: number
  asked?: { at: Date; status: number | null; answer: OrgHomeAnswer | null }
}

/** One request, checked here again and then put to lgrai.app; the home row here is read once more after the answer. */
async function verdictOn(req: OldCopyRemoval, here: string, now: Date, fetchImpl: typeof fetch): Promise<Verdict> {
  if (!isId(req.orgId)) return { code: 'not_found', localEpoch: 0 }
  const before = await localRefusal(req.orgId, req.typedName, here)
  if (before.code) return { code: before.code, localEpoch: before.home.epoch }
  const heard = await askHome(req.orgId, now, fetchImpl)
  if (!heard.asked) return { code: 'cloud_unreachable', localEpoch: before.home.epoch }
  const judged = judgeOrgHome(heard.status, heard.body)
  // An answer about another org is no answer about this one, even one that confirms.
  const { answer, code } = judged.answer && judged.answer.orgId !== req.orgId ? { answer: null, code: 'cloud_unreachable' as const } : judged
  // A move may have frozen the home row here while lgrai.app was asked: any change refuses.
  const after = await homeOf(req.orgId, { fresh: true })
  const moved = after.home !== before.home.home || after.state !== before.home.state || after.epoch !== before.home.epoch
  return { code: code ?? (moved ? 'moving' : null), localEpoch: after.epoch, asked: { at: now, status: heard.status, answer } }
}

/** The request's phase, set once: only a request still `requested` is decided, so two ticks never decide one twice. */
async function settle(id: string, v: Verdict, now: Date): Promise<number> {
  const set: Record<string, unknown> = { 'value.phase': v.code ? 'refused' : 'confirmed', 'value.localEpoch': v.localEpoch, 'value.decidedAt': now }
  if (v.asked) Object.assign(set, { 'value.askedAt': v.asked.at, 'value.status': v.asked.status, 'value.answer': v.asked.answer })
  if (v.code) set['value.refusal'] = { code: v.code, message: OLD_COPY_WORDS[v.code] }
  const res = await NodeState.updateOne({ _id: id, 'value.phase': 'requested' }, { $set: set })
  return res.modifiedCount
}

/**
 * The tick, on a server: each request in phase `requested` is checked here again (the home row, the
 * data, the name) and then put to lgrai.app. It is `confirmed`, with lgrai.app's answer and the epoch
 * of this server's home row of the org, or `refused` with its code and words. A request that fails to
 * be decided stays `requested` for the next tick. Answers how many requests it decided.
 */
export async function oldCopyTick(now = new Date(), fetchImpl: typeof fetch = fetch): Promise<number> {
  const here = serverId()
  if (!here) return 0
  const rows = await NodeState.find({ _id: { $regex: `^${PREFIX}` }, 'value.phase': 'requested' }).lean()
  let decided = 0
  for (const row of rows) {
    const req = row.value as unknown as OldCopyRemoval
    try {
      const v = await verdictOn(req, here, now, fetchImpl)
      const n = await settle(row._id, v, now)
      decided += n
      if (n) logger.info({ orgId: req.orgId, requestId: req.requestId, phase: v.code ? 'refused' : 'confirmed', code: v.code }, 'Old copy: a removal request is decided')
    } catch (err) {
      logger.error({ orgId: req.orgId, requestId: req.requestId, err: String(err) }, 'Old copy: a removal request could not be decided; the next tick tries again')
    }
  }
  return decided
}

/** The home rows here, raw: the fence marks a row with a field the model does not declare. */
const homes = () => OrgHome.collection

/** Why a kept import of the org ended, in its own record. */
const ENDED = 'ended by the removal of the old copy of the org on this server; what it kept is still in its file here'

/**
 * Before anything goes: the fence, then the licence. The fence is ONE conditional update that freezes the
 * home row here only while it is exactly what the request was confirmed against (`global`, `active`, its
 * `localEpoch`). `home` stays `global`, so the home gate still reads the org as not here, and a take-over
 * or a move cannot freeze the row for itself meanwhile. The row is marked with the record's key, so a
 * round that stopped between the fence and the licence knows the fence as its own; a row frozen by
 * anything else is not. Any other row refuses the request `moving`, and nothing is removed. The licence
 * is the phase `removing`, written out of `confirmed` by a conditional write, so one process goes on.
 * Answers whether this one holds it. A round that read the request as `confirmed` may reach the fence
 * after another round removed the copy and lifted its own: the row is then `active` again, and this
 * round freezes it for nothing. So a round that does not win the licence takes the fence off again,
 * unless the record is `removing`, when the round that holds the licence still needs it.
 */
async function fence(id: string, req: OldCopyRemoval, now: Date): Promise<boolean> {
  const orgId = new mongoose.Types.ObjectId(req.orgId)
  const epoch = req.localEpoch
  let ours = false
  if (typeof epoch === 'number') {
    const r = await homes().updateOne({ orgId, home: 'global', state: 'active', epoch }, { $set: { state: 'frozen', fencedBy: id } })
    forgetHome(orgId)
    ours = r.modifiedCount === 1 || !!(await homes().findOne({ orgId, home: 'global', state: 'frozen', epoch, fencedBy: id }))
  }
  if (!ours) {
    const refusal = { code: 'moving', message: OLD_COPY_WORDS.moving }
    const r = await NodeState.updateOne({ _id: id, 'value.phase': 'confirmed' }, { $set: { 'value.phase': 'refused', 'value.decidedAt': now, 'value.refusal': refusal } })
    if (r.modifiedCount) logger.warn({ orgId: req.orgId, requestId: req.requestId }, 'Old copy: the home row changed after the request was confirmed; nothing was removed')
    return false
  }
  const r = await NodeState.updateOne({ _id: id, 'value.phase': 'confirmed' }, { $set: { 'value.phase': 'removing', 'value.removingAt': now } })
  if (r.modifiedCount === 1) return true
  const record = await NodeState.findById(id, { 'value.phase': 1 }).lean()
  if ((record?.value as { phase?: unknown } | undefined)?.phase !== 'removing') await unfence(id, req)
  return false
}

/** The fence comes off by a conditional update: only from a row still `global`, `frozen`, at the fenced epoch and with this request's mark. */
async function unfence(id: string, req: OldCopyRemoval): Promise<void> {
  const orgId = new mongoose.Types.ObjectId(req.orgId)
  await homes().updateOne({ orgId, home: 'global', state: 'frozen', epoch: req.localEpoch, fencedBy: id }, { $set: { state: 'active' }, $unset: { fencedBy: '' } })
  forgetHome(orgId)
}

/**
 * Past the licence, what goes, in this order, each step safe to run again: the kept imports of the org end
 * as a take-over ends them; the desktop enrollment keys and codes of the org go, and the record of the
 * keys' uses with them, since it names the org and its machines and can answer nothing once the keys are
 * gone; then the credentials lgrai.app delivered for it; the mirror's pages of the org are emptied; and
 * LAST the org's documents, by the delete a take-over uses. Every delete is filtered by the org's id. No person goes, no credential
 * without a source, no file and no node row. Each count is added to the record as its delete runs. It goes
 * on only while the home row still carries this request's fence: without the fence a move may have
 * brought the org here since, and what it brought is no old copy.
 */
async function removeCopy(id: string, req: OldCopyRemoval, now: Date): Promise<boolean> {
  const db = mongoose.connection.db
  if (!db) throw new Error('the database is not connected')
  const orgId = new mongoose.Types.ObjectId(req.orgId)
  if (!(await homes().findOne({ orgId, home: 'global', state: 'frozen', epoch: req.localEpoch, fencedBy: id }))) {
    throw new Error('the home row here no longer carries the fence of this removal; nothing more is removed without it')
  }
  const add = async (field: string, n: number) => {
    if (n) await NodeState.updateOne({ _id: id, 'value.phase': 'removing' }, { $inc: { [`value.${field}`]: n } })
  }
  const tally = (collection: string, n: number) => add(`counts.${collection}`, n)
  const ended = await NodeState.updateMany(
    { _id: { $regex: '^kept-import:' }, 'value.orgId': req.orgId, 'value.state': { $in: ['requested', 'running'] } },
    { $set: { 'value.state': 'done', 'value.doneAt': now, 'value.leaseUntil': null, 'value.error': ENDED } },
  )
  await add('endedImports', ended.modifiedCount)
  // Raw, as a take-over removes them: the org is frozen here and the write guard refuses its writes.
  await tally(DesktopEnrollmentKey.collection.collectionName, (await DesktopEnrollmentKey.collection.deleteMany({ orgId })).deletedCount)
  await tally(DesktopEnrollmentCode.collection.collectionName, (await DesktopEnrollmentCode.collection.deleteMany({ orgId })).deletedCount)
  await tally(DesktopEnrollmentKeyUse.collection.collectionName, (await DesktopEnrollmentKeyUse.collection.deleteMany({ orgId })).deletedCount)
  await tally(LocalCredential.collection.collectionName, (await LocalCredential.deleteMany({ forOrgId: orgId, source: 'lgrai' })).deletedCount)
  await ReplOrg.collection.updateOne({ orgId }, { $set: { pages: [] } })
  await discardMoveImport(db, orgId, tally)
  const r = await NodeState.updateOne({ _id: id, 'value.phase': 'removing' }, { $set: { 'value.phase': 'removed', 'value.removedAt': now }, $unset: { 'value.error': '' } })
  return r.modifiedCount === 1
}

/**
 * After `removed`, the fence comes off (`unfence`). The row ends as it began. A row held meanwhile (by a
 * restore) keeps the mark, and a later round lifts it.
 */
async function lift(id: string, req: OldCopyRemoval, now: Date): Promise<void> {
  await unfence(id, req)
  if (await homes().findOne({ orgId: new mongoose.Types.ObjectId(req.orgId), fencedBy: id })) return
  await NodeState.updateOne({ _id: id, 'value.phase': 'removed', 'value.liftedAt': { $exists: false } }, { $set: { 'value.liftedAt': now } })
}

/** The route of lgrai.app that hears of a removal, the time it is given, and the route's bounds on the report. */
const REPORT_PATH = '/api/node/v1/old-copy-removed'
const REPORT_MS = 15_000
const REPORT_DOCUMENTS = 200
const PLAIN = /^[A-Za-z0-9_-]{1,64}$/

/** A string cut to `max` UTF-16 units, without leaving half of a surrogate pair at its end. */
function clip(s: string, max: number): string {
  const t = s.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t
}

/** A time an answer carries, or `or` when it carries none that reads as a time. */
function timeOr(v: unknown, or: Date): Date {
  const d = typeof v === 'string' ? new Date(v) : null
  return d && !Number.isNaN(d.getTime()) ? d : or
}

/**
 * The report of a removal, inside the bounds lgrai.app's route sets. `removalId` is the org's id, the
 * request's number and the time of the request in base 36: the same on every try of one removal, and
 * another for each removal of the org here, even if the numbering started over. Only collections with a
 * plain name and a whole count are sent, the 200 largest; `cut` counts the ones left out.
 */
export function reportOf(req: OldCopyRemoval): { report: OldCopyRemovalReport; cut: number } {
  const all = Object.entries(req.counts ?? {})
  const documents = all
    .filter(([name, count]) => PLAIN.test(name) && Number.isSafeInteger(count) && count >= 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, REPORT_DOCUMENTS)
    .map(([name, count]) => ({ name, count }))
  const by = req.requestedBy
  const report: OldCopyRemovalReport = {
    orgId: req.orgId,
    removalId: `${req.orgId}-${req.requestId}-${new Date(req.requestedAt).getTime().toString(36)}`,
    at: new Date(req.removedAt ?? req.liftedAt ?? 0).toISOString(),
    by: clip(by?.name || by?.username || by?.userId || '', 200),
    documents,
  }
  return { report, cut: all.length - documents.length }
}

/**
 * A removed record whose fence is lifted is reported to lgrai.app, one try per round, until lgrai.app
 * answers 200: `heardAt` is then written (lgrai.app's own time when its answer carries one) and the record
 * is not reported again. Any other answer, or none, leaves the report to the next round. What the try met
 * is written as `reportTry` only when it differs from what the record holds, and logged only then, so a
 * refusal that stands costs one write. The call is made as the tick makes its own.
 */
async function reportRemoval(id: string, now: Date, fetchImpl: typeof fetch): Promise<void> {
  const row = await NodeState.findById(id).lean()
  const req = row?.value as unknown as OldCopyRemoval | undefined
  if (req?.phase !== 'removed' || !req.liftedAt || req.heardAt) return
  const { report, cut } = reportOf(req)
  let status: number | null = null
  let answer: { heardAt?: unknown; code?: unknown } | null = null
  let err: string | null = null
  try {
    const token = readNodeToken(config.outbox.tokenFile, now.getTime())
    if (!token) throw new Error('this server holds no token for lgrai.app')
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) }
    const res = await caller(token, fetchImpl)(REPORT_PATH, init, REPORT_MS)
    status = res.status
    // A body that is not JSON carries no time and no code: the status alone decides, and the log says why.
    answer = await res.json().catch((e: unknown) => {
      err = `the answer is not JSON: ${String(e)}`
      return null
    })
  } catch (e) {
    err = String(e)
  }
  const unheard = { _id: id, 'value.phase': 'removed', 'value.heardAt': { $exists: false } }
  const counted = cut ? { 'value.reportCut': cut } : {}
  const who = { orgId: req.orgId, requestId: req.requestId, removalId: report.removalId }
  if (status === 200) {
    const heardAt = timeOr(answer?.heardAt, now)
    await NodeState.updateOne(unheard, { $set: { 'value.heardAt': heardAt, ...counted }, $unset: { 'value.reportTry': '' } })
    logger.info({ ...who, heardAt }, 'Old copy: lgrai.app heard of the removal')
    return
  }
  const code = typeof answer?.code === 'string' ? clip(answer.code, 64) : null
  if (req.reportTry && req.reportTry.status === status && req.reportTry.code === code) return
  await NodeState.updateOne(unheard, { $set: { 'value.reportTry': { triedAt: now, status, code }, ...counted } })
  logger.warn({ ...who, status, code, err }, 'Old copy: lgrai.app has not taken the report of the removal; each round tries again')
}

/**
 * One round of the old copy's work on a server, in this order: the requests are decided (`oldCopyTick`);
 * each `confirmed` one is fenced, licensed and removed; a `removing` one is finished without asking
 * lgrai.app again, since past the licence the copy may be partly gone; the fence of a `removed` one is
 * lifted, and once it is, the removal is reported to lgrai.app until lgrai.app has heard of it. A step that
 * fails leaves its request where it stands, with the error on the record, for the next round. Answers how
 * many requests it decided and how many removals it finished.
 */
export async function oldCopyRound(now = new Date(), fetchImpl: typeof fetch = fetch): Promise<{ decided: number; removed: number }> {
  const decided = await oldCopyTick(now, fetchImpl)
  if (!serverId()) return { decided, removed: 0 }
  const rows = await NodeState.find({
    _id: { $regex: `^${PREFIX}` },
    $or: [{ 'value.phase': { $in: ['confirmed', 'removing'] } }, { 'value.phase': 'removed', 'value.heardAt': { $exists: false } }],
  }).lean()
  let removed = 0
  for (const row of rows) {
    const req = row.value as unknown as OldCopyRemoval
    try {
      if (req.phase !== 'removed') {
        if (req.phase === 'confirmed' && !(await fence(row._id, req, now))) continue
        if (!(await removeCopy(row._id, req, now))) continue
        removed++
        logger.info({ orgId: req.orgId, requestId: req.requestId }, 'Old copy: removed from this server')
      }
      if (!req.liftedAt) await lift(row._id, req, now)
      await reportRemoval(row._id, now, fetchImpl).catch((e: unknown) => {
        logger.warn({ orgId: req.orgId, requestId: req.requestId, err: String(e) }, 'Old copy: the report of the removal could not be made; the next round tries again')
      })
    } catch (err) {
      const message = String((err as Error | null)?.message ?? err).slice(0, 500)
      await NodeState.updateOne({ _id: row._id, 'value.phase': 'removing' }, { $set: { 'value.error': { at: now, message } } }).catch((e: unknown) => {
        logger.warn({ orgId: req.orgId, requestId: req.requestId, err: String(e) }, 'Old copy: the error could not be written on the record')
      })
      logger.error({ orgId: req.orgId, requestId: req.requestId, err: message }, 'Old copy: the removal stopped short; the next round goes on')
    }
  }
  return { decided, removed }
}
