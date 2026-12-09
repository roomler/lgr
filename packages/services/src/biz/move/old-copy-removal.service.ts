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
import { mongoose } from 'db/connection'
import { NodeState, Org } from 'db/models'
import { homeOf, thisNode, type OrgHomeInfo } from 'db/home/home'
import type { OrgHomeAnswer } from './old-copy.service.js'
import { orgHasData } from './move-bundle.js'
import { MoveError } from './move.service.js'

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
  /** When lgrai.app was asked, what it answered, and the epoch of this server's own home row of the org then. */
  askedAt?: Date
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
