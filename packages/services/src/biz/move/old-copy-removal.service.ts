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
 * so no removal of the org's data touches it. Its phase is `requested`, then `confirmed` or `refused`.
 * A refusal is final for its request: the administrator asks again, and a new request is written only
 * once no request of the org is open.
 *
 * Nothing in this file removes anything.
 */
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NodeState, Org } from 'db/models'
import { homeOf, thisNode, type OrgHomeInfo } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { readNodeToken } from '../relay/outbox-worker.js'
import type { OrgHomeAnswer } from './old-copy.service.js'
import { orgHasData } from './move-bundle.js'
import { MoveError } from './move.service.js'
import { caller } from './move-worker.service.js'

export type OldCopyPhase = 'requested' | 'confirmed' | 'refused'

/** The words of every refusal, kept on the record with its code. */
export const OLD_COPY_WORDS = {
  not_found: 'No such organization here.',
  lives_here: 'This organization lives on this server; this action removes only the copy it left when it moved away.',
  moving: 'A move of the organization is under way; nothing was removed.',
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
}

const PREFIX = 'old-copy:'
const OPEN: OldCopyPhase[] = ['requested', 'confirmed']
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
 * the name of the org in that data.
 */
export async function localRefusal(orgId: string, typed: string, here: string): Promise<{ code: OldCopyRefusalCode | null; home: OrgHomeInfo }> {
  const home = await homeOf(orgId, { fresh: true })
  if (home.home === here && home.state === 'active') return { code: 'lives_here', home }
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
  const { answer, code } = judgeOrgHome(heard.status, heard.body)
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
