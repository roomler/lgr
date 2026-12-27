import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { FiscalDevice, FiscalPresence, type FiscalHolderKind, type IFiscalPresence } from 'db/models'
import { homeScope } from 'db/home/home'
import { moment, since as agoOf, type DeviceHeld, type Moment } from './hot-path-key.js'

/**
 * FR-24.45–24.48: who holds a fiscal device, across every pod (`fiscal_presence`).
 *
 * The row is claimed when a bridge registers (or the server opens a TCP device), heartbeated every
 * `HEARTBEAT_MS` by the holder, and released when it lets go. Reads (`connected`, "connected via")
 * come from live rows, so a sibling pod's bridge counts, and a crashed pod's row stops counting
 * after `DEAD_MS`.
 *
 * ⚠ #1630: `heartbeatAt` goes by the DATABASE's clock alone: it is written with `$currentDate` (`beatNow`) and read against `$$NOW`
 * (`beatWithin`). Its TTL index deletes by that clock, and a process whose own was 5 minutes behind had its row deleted under a
 * print, at every sweep. `connectedAt` is this process's, and only ever compared for being equal.
 */

export const HEARTBEAT_MS = 5_000
export const DEAD_MS = 20_000

/** #1626: older than this, a row here may be another process's by now. Short of `DEAD_MS` by what one command and two machines' clocks take; two heartbeats may fail before it. */
export const MAY_BE_TAKEN_MS = 15_000

/**
 * #1626: when this process last SENT a heartbeat of each row it holds that landed, a claim counted as one, so that a print need
 * not read the database to know that its device is its own. `claimedAt`: the row's `connectedAt`, as written. ⚠ A claim is told
 * by itself, its connection and that moment, and never by which of two moments came first: a wall clock set back after a till had
 * connected made its claim younger than every print, and none printed until the clock had passed it again.
 */
interface Beat { connId: string; kind: FiscalHolderKind; /** Whose connection it is (`principalOf`). */ who?: string; claimedAt: Date; at: Moment; /** Its row went, or it was let go here: a row that is its own again brings only the first back (#1630). */ gone?: 'lost' | 'let-go' }
const beats = new Map<string, Beat>()
const beatKey = (key: PresenceKey) => `${key.orgId}:${key.deviceNumber}`
function landed(key: PresenceKey, connId: string, at: Moment): void {
  const beat = beats.get(beatKey(key))
  if (beat?.connId === connId) beat.at = at
}
/** #1630: the row that stands is this connection's, by the claim it names. What a print began on is kept only while it is that very claim. */
function stands(key: PresenceKey, row: IFiscalPresence, at: Moment): void {
  const beat = beats.get(beatKey(key))
  if (beat?.connId === row.connId && !beat.gone && +beat.claimedAt === +row.connectedAt) beat.at = at
  else beats.set(beatKey(key), { connId: row.connId, kind: row.kind, claimedAt: row.connectedAt, at, who: principalOf(row) })
  if (row.evict) beats.get(beatKey(key))!.gone = 'lost'
}
/** ⚠ A bridge that goes takes its line with it. A device the server opened over TCP still answers until it is closed, and that is after. */
function letGo(key: PresenceKey, connId: string): void {
  const beat = beats.get(beatKey(key))
  if (beat?.connId !== connId) return
  if (beat.kind === 'server') beat.gone = 'let-go'
  else beats.delete(beatKey(key))
}

/** #1637: whether another connection of this process has the device by now: this one claimed it before, and heard so only after. */
export function heldByAnother(key: PresenceKey, connId: string): boolean {
  const beat = beats.get(beatKey(key))
  return !!beat && beat.connId !== connId
}

/**
 * #1641: the ids of this process's connections, in the order they were OPENED. A page and a till open the next one only once they
 * gave the one before up, so of two of the same page or till the later opened is the one it listens on, whatever order their
 * registrations and the database's answers come in. ⚠ `RUN`: a container started again in its pod has the same `POD_ID`, and counts from 1.
 */
const RUN = randomUUID()
let opened = 0
export const nextConnId = (): string => `${RUN}:${++opened}`
const orderOf = (connId: string): number => connId.startsWith(`${RUN}:`) ? Number(connId.slice(RUN.length + 1)) : NaN
/** Whether `a` was opened after `b`; undefined where one of them is no numbered connection of this run. */
function openedAfter(a: string, b: string): boolean | undefined {
  const by = orderOf(a) - orderOf(b)
  return Number.isNaN(by) ? undefined : by > 0
}

/** ⚠ Never an ok without a row (#1630): whoever asked tries again. */
const cameAndWent = () => new Error('The fiscal device came and went while it was being connected. Try again.')

/**
 * This process, as the rows name it: its host and its process id. ⚠ Not the hostname alone: two
 * processes on one machine (a test's two pods, a developer's) share it, and each would read the
 * other's rows as its own and never forward. In Kubernetes the hostname is the pod's name.
 */
export const POD_ID = `${hostname()}#${process.pid}`

/**
 * Whether a row is this process's part, though it may name another: its own; one an earlier run of it left at this address
 * (`self`, lgr#555); and every one on a master, where one API serves. A row of another process there is one that is gone and
 * could not take its rows back (FR-20.127: the API after a handover has a port of its own, so the address tells nothing).
 * ⚠ Never ask such a process: on a master the call ends at the egress proxy, with a 501 for the person at the till.
 */
export function isOurs(row: { podId: string; podAddr?: string | null }, self?: string | null): boolean {
  return row.podId === POD_ID || config.node.role === 'master' || (!!self && row.podAddr === self)
}

/** Whether the process a row names is known to be gone: one of this machine, whose number no process has now. */
export function holderIsGone(row: { podId: string }): boolean {
  const [host, pid] = row.podId.split('#')
  if (host !== hostname() || !Number(pid)) return false
  try {
    process.kill(Number(pid), 0)
    return false
  } catch (e) {
    return (e as { code?: string }).code === 'ESRCH'
  }
}

export interface FiscalHolder {
  kind: FiscalHolderKind
  label: string
  userId?: string
  desktopId?: string
  instanceId?: string
}

export interface PresenceKey {
  orgId: string
  deviceNumber: string
}

let indexes: Promise<unknown> | null = null
function indexesReady(): Promise<unknown> {
  indexes ??= FiscalPresence.init().catch((e) => { indexes = null; throw e })
  return indexes
}

/** A heartbeat, by the database's clock. */
const beatNow = { $currentDate: { heartbeatAt: true } } as const
/** A claim: a heartbeat, and since when the row is this connection's (#1641), by that clock too. */
const claimNow = { $currentDate: { heartbeatAt: true, takenAt: true } } as const
/** What a query asks of a row that heartbeated within `ms`, by the database's clock. A live one: within `DEAD_MS`. */
export const beatWithin = (ms: number) => ({ $expr: { $gte: ['$heartbeatAt', { $subtract: ['$$NOW', ms] }] } })

/**
 * Who holds a device, the same across its reconnects; undefined where nothing tells two of them apart.
 * ⚠ A browser tab is recognised by its `instanceId` only. Two tabs of the same cashier are two
 * principals, and only one of them may hold the port.
 */
function principalOf(h: Pick<FiscalHolder, 'kind' | 'desktopId' | 'instanceId'> & { podId?: string }): string | undefined {
  const id = h.kind === 'desktop' ? h.desktopId : h.kind === 'user' ? h.instanceId : h.podId ?? POD_ID
  return id ? `${h.kind}:${id}` : undefined
}
/** The same principal as the row's, reconnecting: it takes its own row over at once, and is never told that somebody took its device (#1641). */
export function samePrincipal(row: Parameters<typeof principalOf>[0], holder: FiscalHolder): boolean {
  const who = principalOf(holder)
  return !!who && principalOf(row) === who
}

/** #1649: how long a claim asks again which of two connections is the later: no longer than a refused till waits for its next try. */
const ASK_SINCE_MS = 2_000

export type ClaimResult =
  | { ok: true; previous: IFiscalPresence | null }
  | { ok: false; holder: IFiscalPresence; /** The holder is another PC, connected as this same till (`anotherPc`). */ twoPcs?: true }

/**
 * Claim a device for this connection. Succeeds when nobody holds it, when the holder's row is dead,
 * when the holder is this same principal reconnecting, or when `takeover` is asked for (an admin;
 * the caller checks the right). `previous` is the row that was replaced, so the caller can evict a
 * socket of its own or audit the takeover.
 *
 * ⚠ #1641: a connection never takes a device from a LATER one of the same page or till, whose print it would cut. Here the order
 * of their opening says which is later; of another process's, whether its row was taken since this one opened (`openedAt`), by the
 * database's clock, however slowly it answers (#1649). The later one refused by that, in the moment both sign in, tries again and is then the latest.
 * `back`: a routed bridge whose row went takes it back, and takes none from another process: that one is the later.
 * `anotherPc` (#1649): asked before a row is taken, whether another PC, connected as this same till, is there still.
 * ⚠ After `isLater`: it may take a second, in which an old connection's claim may land.
 */
export async function claimPresence(
  key: PresenceKey & { deviceId: string },
  holder: FiscalHolder,
  conn: { connId: string; podAddr?: string | null; openedAt?: Moment },
  opts: { takeover?: boolean; back?: boolean; anotherPc?: () => Promise<boolean> } = {},
): Promise<ClaimResult> {
  // ⚠ The unique index IS the rule: wait until it exists (Mongoose builds indexes in the background).
  await indexesReady()
  const at = moment()
  const doc = {
    orgId: new mongoose.Types.ObjectId(key.orgId),
    deviceNumber: key.deviceNumber,
    deviceId: new mongoose.Types.ObjectId(key.deviceId),
    kind: holder.kind,
    label: holder.label,
    ...(holder.userId ? { userId: holder.userId } : {}),
    ...(holder.desktopId ? { desktopId: holder.desktopId } : {}),
    ...(holder.instanceId ? { instanceId: holder.instanceId } : {}),
    podId: POD_ID,
    ...(conn.podAddr ? { podAddr: conn.podAddr } : {}),
    connId: conn.connId,
    connectedAt: new Date(),
  }
  const who = principalOf(doc)
  // What the row it replaces may have, and this one has not.
  const without = Object.fromEntries(['userId', 'desktopId', 'instanceId', 'podAddr', 'evict', 'twinAt'].filter(f => !(f in doc)).map(f => [f, 1]))
  let before = beats.get(beatKey(key))
  // ⚠ What a heartbeat, or a later claim of this connection, put here before this answer came is younger than it, and a print may
  // have begun on it: it stays, gone since or not. The line from before this claim never does: its row was another.
  const claimed = () => {
    const beat = beats.get(beatKey(key))
    if (beat !== before && beat?.connId === conn.connId) return
    beats.set(beatKey(key), { connId: conn.connId, kind: holder.kind, claimedAt: doc.connectedAt, at, who })
  }
  /** #1641: this page's or till's later connection has the line: this one is given up, whatever the row says. Its line is the answer. */
  const laterHere = (): IFiscalPresence | null => {
    const line = beats.get(beatKey(key))
    if (!line || !who || line.who !== who || !openedAfter(line.connId, conn.connId)) return null
    return { ...doc, connId: line.connId, connectedAt: line.claimedAt } as unknown as IFiscalPresence
  }
  /** The same of a row that was read, its own principal's. */
  const isLater = async (row: IFiscalPresence): Promise<boolean> => {
    const here = openedAfter(row.connId, conn.connId)
    if (here !== undefined) return here
    if (opts.back) return true
    if (!conn.openedAt) return false
    // #1649: the moment it opened, by the database's clock. ⚠ That lies between two: the answer names a moment of its own way, and
    // each way may be slow. Counted as the question went out alone, a slow one hid a later claim, and its print was cut. A row
    // taken between the two says nothing yet, and it is asked again: one quick answer tells.
    const from = moment()
    do {
      const before = agoOf(conn.openedAt)
      const its = await FiscalPresence.findOne({ _id: row._id, connId: row.connId }, { takenAt: 1, now: '$$NOW' }).lean<{ takenAt?: Date; now: Date }>().exec()
      // ⚠ Not one of a moment to come: a database whose clock was set back would keep a till off its own device until then.
      if (!its?.takenAt || its.takenAt > its.now) return false
      const held = +its.now - +its.takenAt
      if (held <= before) return true
      if (held > agoOf(conn.openedAt)) return false
    } while (agoOf(from) < ASK_SINCE_MS)
    // Still not known: refused, which cuts nothing. The next connection opens a second or more later, and the row's moment stays.
    return true
  }
  /**
   * #1637: this claim was written, and another connection here may have been answered before it, and prints. A later one of the
   * same page or till has the device: a row this one put in where the later one's had gone is taken out again (#1641). Of any
   * other, only the row says which claim came last, and it is read again for as long as the line changes meanwhile.
   * Null: this claim stands, and nothing ran since that was known. `again`: the row went, or is another claim of this very
   * connection, or of an earlier one, so the claim is made once more.
   */
  const passedBy = async (claimedAt: Date): Promise<IFiscalPresence | 'again' | null> => {
    for (let line = beats.get(beatKey(key)); line && line !== before && line.connId !== conn.connId; line = beats.get(beatKey(key))) {
      const later = laterHere()
      if (later) {
        await releasePresence(key, conn.connId)
        return later
      }
      before = line
      const row = await FiscalPresence.findOne({ orgId: doc.orgId, deviceNumber: key.deviceNumber }).lean<IFiscalPresence>().exec()
      if (row && row.connId !== conn.connId && openedAfter(conn.connId, row.connId) !== true) return row
      if (row?.connId !== conn.connId || +row.connectedAt !== +claimedAt) return 'again'
    }
    return null
  }
  let previous: IFiscalPresence | null = null
  for (let attempt = 0; attempt < 5; attempt++) {
    const later = laterHere()
    if (later) return { ok: false, holder: later }
    let wrote = false
    try {
      // An insert: no row has this id. ⚠ Not `create`, which knows no `$currentDate`.
      await FiscalPresence.updateOne({ _id: new mongoose.Types.ObjectId() }, { $set: doc, ...claimNow }, { upsert: true }).exec()
      wrote = true
    } catch (e: any) {
      if (e?.code !== 11000) throw e
    }
    if (!wrote) {
      // Lean: a hydrated row has an `evict`, an empty one, whether it was asked to let go or not.
      const row = await FiscalPresence.findOne({ orgId: doc.orgId, deviceNumber: key.deviceNumber }).lean<IFiscalPresence>().exec()
      if (!row) continue // released between the insert and the read: try again
      // A re-register of this very connection. ⚠ Its claim may be one whose answer never came: it is put in memory by its row (#1630).
      if (row.connId === conn.connId) {
        if (!await beatOf(row)) continue
        const its = await passedBy(row.connectedAt)
        if (its === 'again') continue
        if (its) return { ok: false, holder: its }
        stands(key, row, at)
        return { ok: true, previous }
      }
      // Replace only the row we read: if someone else replaced it meanwhile, read again. A live one of somebody else stays.
      const its = { _id: row._id, connId: row.connId }
      if (samePrincipal(row, holder) ? await isLater(row) : !opts.takeover && await FiscalPresence.exists({ ...its, ...beatWithin(DEAD_MS) }).exec()) return { ok: false, holder: row }
      if (await opts.anotherPc?.()) return { ok: false, holder: row, twoPcs: true }
      if ((await FiscalPresence.updateOne(its, { $set: doc, $unset: without, ...claimNow }).exec()).matchedCount !== 1) continue
      previous ??= row
    }
    const its = await passedBy(doc.connectedAt)
    if (!its) {
      claimed()
      return { ok: true, previous }
    }
    if (its !== 'again') return { ok: false, holder: its }
    // ⚠ Another claim from here on, by its moment too: a print begun on the one that went stays lost.
    doc.connectedAt = new Date(Math.max(Date.now(), +doc.connectedAt + 1))
    before = beats.get(beatKey(key))
  }
  const row = await FiscalPresence.findOne({ orgId: doc.orgId, deviceNumber: key.deviceNumber }).exec()
  if (row) return { ok: false, holder: row }
  throw cameAndWent()
}

/** A heartbeat of the row as it was read: whether it still stands, by the same claim. */
async function beatOf(row: Pick<IFiscalPresence, '_id' | 'connId' | 'connectedAt'>): Promise<boolean> {
  return (await FiscalPresence.updateOne({ _id: row._id, connId: row.connId, connectedAt: row.connectedAt }, beatNow).exec()).matchedCount === 1
}

/** Why a holder lost its row: another connection has it, or someone asked it to let go. */
export type LostReason = { connId: string; reason: 'taken_over' | 'replaced' | 'released' | string; by?: string }

/**
 * The holder's heartbeat. Returns the connections that no longer own their row, with why: the row
 * names another connection (taken over, or `replaced` where that is the same page or till, `as`, #1641),
 * carries an `evict` (a revocation or a takeover decided on another pod), or is gone.
 *
 * ⚠ #1630: a row that is this connection's, by a claim memory does not know (its answer never came), is its own from here on. A
 * print that began before that claim stays lost.
 */
export async function heartbeatPresence(held: Array<PresenceKey & { connId: string; as?: FiscalHolder }>): Promise<LostReason[]> {
  const at = moment()
  const lost: LostReason[] = []
  for (const h of held) {
    const beat = beats.get(beatKey(h))
    const its = beat?.connId === h.connId ? beat : undefined
    const res = await FiscalPresence.updateOne(
      { orgId: new mongoose.Types.ObjectId(h.orgId), deviceNumber: h.deviceNumber, connId: h.connId, evict: { $exists: false }, ...(its && !its.gone ? { connectedAt: its.claimedAt } : {}) },
      beatNow,
    ).exec()
    if (res.matchedCount === 1 && its?.gone !== 'lost') { landed(h, h.connId, at); continue }
    // Lost, and its line is only cut by whoever is told of it: a print has to hear of it first.
    if (its) its.gone ??= 'lost'
    const row = await FiscalPresence.findOne({ orgId: new mongoose.Types.ObjectId(h.orgId), deviceNumber: h.deviceNumber }).lean<IFiscalPresence>().exec()
    if (row && row.connId === h.connId && !row.evict) {
      // #1637: unless another connection claimed it here while this was asked.
      if (its?.gone === 'lost' && await beatOf(row) && beats.get(beatKey(h)) === its) stands(h, row, at)
      continue
    }
    if (row && row.connId === h.connId && row.evict) lost.push({ connId: h.connId, reason: row.evict.reason })
    else if (row && h.as && samePrincipal(row, h.as)) lost.push({ connId: h.connId, reason: 'replaced' })
    else if (row) lost.push({ connId: h.connId, reason: 'taken_over', by: row.label })
    else lost.push({ connId: h.connId, reason: 'released' })
  }
  return lost
}

/**
 * #1617: whether nobody but this process has held the device since `claim`: the row that stands is that very one. A row it lost
 * and claimed back is another (`connectedAt`), and what was printed in between is anybody's. ⚠ One write, and it
 * is a heartbeat: a process that stood still has a row the next to ask for the device may take, and from here on not before
 * `DEAD_MS`.
 *
 * ⚠ This process by its name, never `isOurs`: on a master that is true of every row. While a standby takes over (FR-20 B52) two
 * APIs serve there, a till that reconnects gives its row to the new one at once, and a run of the old one that stood still would
 * have taken the new one's device for its own. Nor does a run of the new one need an old row: it prints on what it claimed itself.
 */
export async function heldAllAlong(key: PresenceKey, claim: { connId: string; claimedAt: Date }): Promise<boolean> {
  const at = moment()
  const mine = await FiscalPresence.findOneAndUpdate(
    { orgId: new mongoose.Types.ObjectId(key.orgId), deviceNumber: key.deviceNumber, podId: POD_ID, connId: claim.connId, connectedAt: claim.claimedAt, evict: { $exists: false } },
    beatNow,
  ).lean().exec()
  if (mine) landed(key, claim.connId, at)
  return !!mine
}

/**
 * #1626: the device as this process holds it now, by the claim that stands: nobody else may have it from here on. Late where the
 * last heartbeat is old. Lost where this very connection lost its row, claimed back since or not, and where the server let go of a
 * device of its own under the print (a stop that waits no longer).
 *
 * ⚠ Never late: a device this process has no row on, for there is nothing to grow old, and one whose connection is another by
 * now (its page came back, it was let go), for a print keeps the printer it began on, and its commands go nowhere any more.
 * Every device a till prints on has a row: a bridge claims before its printer is registered, and the server before it opens a TCP
 * one. One that another process holds is printed on there (`fiscal-route.ts`).
 */
export function watchDevice(key: PresenceKey): DeviceHeld {
  const claim = beats.get(beatKey(key))
  const mine = () => { const beat = beats.get(beatKey(key)); return beat?.connId === claim?.connId ? beat : undefined }
  const lost = () => { const beat = mine(); return !!beat && (!!beat.gone || beat !== claim) }
  return {
    late() { const beat = mine(); return !!beat && agoOf(beat.at) > MAY_BE_TAKEN_MS },
    lost,
    alone: async () => !!claim && !lost() && await heldAllAlong(key, claim),
  }
}

/** Let go of a device, only while the row is still this connection's. */
export async function releasePresence(key: PresenceKey, connId: string): Promise<boolean> {
  letGo(key, connId)
  const res = await FiscalPresence.deleteOne({ orgId: new mongoose.Types.ObjectId(key.orgId), deviceNumber: key.deviceNumber, connId }).exec()
  return res.deletedCount === 1
}

/** #1649: another PC, connected as this same till, asked for the device it holds. For the Desktops page (`devicesTwoPcsWant`). */
export async function noteTwoPcs(key: PresenceKey, desktopId: string): Promise<void> {
  await FiscalPresence.updateOne({ orgId: new mongoose.Types.ObjectId(key.orgId), deviceNumber: key.deviceNumber, desktopId }, { $currentDate: { twinAt: true } }).exec()
}

/** Ask the holders of these rows to let go; each acts on its next heartbeat (FR-24.48). */
export async function requestEviction(filter: { desktopId?: string; orgId?: string; deviceNumber?: string }, reason: string): Promise<number> {
  const q: Record<string, unknown> = {}
  if (filter.desktopId) q.desktopId = filter.desktopId
  if (filter.orgId) q.orgId = new mongoose.Types.ObjectId(filter.orgId)
  if (filter.deviceNumber) q.deviceNumber = filter.deviceNumber
  if (!Object.keys(q).length) return 0
  const res = await FiscalPresence.updateMany(q, { $set: { evict: { reason, at: new Date() } } }).exec()
  return res.modifiedCount
}

/** The live row of a device, or null. */
export async function livePresence(key: PresenceKey, opts: { maxTimeMS?: number } = {}): Promise<IFiscalPresence | null> {
  const q = FiscalPresence.findOne({
    orgId: new mongoose.Types.ObjectId(key.orgId),
    deviceNumber: key.deviceNumber,
    ...beatWithin(DEAD_MS),
  })
  // B56 mend 2 (N2): a caller with a deadline of its own (the turn's yes) bounds the read by it.
  if (opts.maxTimeMS) q.maxTimeMS(opts.maxTimeMS)
  return q.lean().exec() as any
}

/** Every live row of an org, by device number: what a device list reads once for all its rows. */
export async function livePresenceByDevice(orgId: string): Promise<Map<string, IFiscalPresence>> {
  const rows = await FiscalPresence.find({ orgId: new mongoose.Types.ObjectId(orgId), ...beatWithin(DEAD_MS) }).lean().exec()
  return new Map(rows.map((r: any) => [String(r.deviceNumber), r]))
}

/** What the POS prints as "connected via …" (FR-14.27), from a live row. */
export function holderOf(row: IFiscalPresence | null | undefined): { kind: 'user' | 'desktop'; label: string; desktopId?: string } | null {
  if (!row || row.kind === 'server') return null
  return row.kind === 'desktop' ? { kind: 'desktop', label: row.label, desktopId: row.desktopId } : { kind: 'user', label: row.label }
}

/**
 * FR-20.136: what the stop of an API that was ended hard did not do, done by the API that serves next, before it does: the
 * devices of its bridges are marked as lost now, so that a sale waits for them (`fiscal/bridge-hold.ts`), then its rows go.
 * Lapsed ones too: the end of an API that hangs and the word after it may take longer than `DEAD_MS`. How many went.
 *
 * ⚠ Only on a master, and only rows of a process that is KNOWN to be gone (`holderIsGone`), never by `isOurs`: that is true of
 * the row of an API that still prints. A process number that came again reads as alive, and its row lapses as ever.
 * ⚠ A row goes as it was read, by its connection: one claimed meanwhile is another's. A late heartbeat of the dead process
 * puts none back (it inserts nothing), and a late claim leaves a row a sale waits on as before (`holdForBridge`).
 *
 * Not lost: a device its holder was asked to let go (`evict`), which is not coming back, and one the server held over TCP,
 * which has a mark of its own (`fiscal-server-holds.ts#markServerHeldLost`).
 */
export async function freeRowsOfTheGone(now = new Date()): Promise<number> {
  if (config.node.role !== 'master') return 0
  const left = (await FiscalPresence.find({ podId: { $ne: POD_ID } }).lean<IFiscalPresence[]>().exec()).filter(holderIsGone)
  if (!left.length) return 0
  const lost = left.filter(r => r.kind !== 'server' && !r.evict).map(r => r.deviceId)
  if (lost.length) await FiscalDevice.updateMany({ _id: { $in: lost }, ...(await homeScope()) }, { $set: { bridgeLostAt: now } }).exec()
  return (await FiscalPresence.deleteMany({ $or: left.map(r => ({ _id: r._id, connId: r.connId })) }).exec()).deletedCount
}

/**
 * FR-24.46: a device marked `online` that no live row holds is `offline`. It replaces the reset a
 * starting pod ran over every device, which with two pods marked offline the devices its sibling
 * held. Idempotent; scoped to the orgs whose home is here (FR-20.5). Returns how many it marked.
 */
export async function markUnheldDevicesOffline(): Promise<number> {
  const online = await FiscalDevice.find({ status: 'online', ...(await homeScope()) }, { _id: 1, orgId: 1, deviceNumber: 1 }).lean().exec()
  if (!online.length) return 0
  const live = await FiscalPresence.find(
    { deviceId: { $in: online.map((d: any) => d._id) }, ...beatWithin(DEAD_MS) },
    { deviceId: 1 },
  ).lean().exec()
  const held = new Set(live.map((r: any) => String(r.deviceId)))
  const unheld = online.filter((d: any) => !held.has(String(d._id))).map((d: any) => d._id)
  if (!unheld.length) return 0
  const res = await FiscalDevice.updateMany({ _id: { $in: unheld }, status: 'online' }, { status: 'offline' }).exec()
  return res.modifiedCount
}
