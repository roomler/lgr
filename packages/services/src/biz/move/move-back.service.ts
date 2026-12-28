/**
 * Moving an org from its master back to lgrai.app (FR-20.80, plan step P3-6c, Part A.6.9): global's
 * side. The org's data never travels as a copy: global's mirror already holds it, and the move waits
 * until the mirror holds ALL of it.
 *
 * 1. **Preflight** (`preflightMoveBack`): the org's home is one of its servers, registered, at Full,
 *    connected and healthy, with no till open and no fiscal command in flight there; its mirror is
 *    live; every file the mirror's rows name is on lgrai.app or on its way (one the server cannot send
 *    blocks the move unless the admin leaves it behind).
 * 2. **Asked** (`startMoveBack`, state `freezing`): the master's move worker freezes the org there,
 *    waits until its last writes are captured, and reports its journal head (`drained`).
 * 3. **Drained** (state `copying`): global answers what it still waits for: its pages up to that head,
 *    every file (a records-only org sends them now), then the master's digests of what it holds,
 *    compared ORDER-INSENSITIVELY with the mirror's over the home's parts (`home-digest.ts`).
 * 4. **Verified** (state `verifying`): the scheduler's tick puts every file back where its row says
 *    (`placeFilesBack`), since global reads an org homed here by path, then flips.
 * 5. **The flip**, in one transaction that first claims the move: the epoch up by one, the home
 *    global, `homeEpochHighWater` with it, the mirror's chain deleted. The master leaves the org on its
 *    next report and keeps a read-only copy. The answer that tells it carries one signed cloud
 *    re-point per desktop of the org (FR-20.82), which the master hands on: its desktops are connected
 *    to it, not here.
 *
 * Until the flip, an abort leaves the home where it was: the master unfreezes on its next report.
 * ⚠ The org's audit trail is written on the master (it is the org's data, and the master is its home
 * until the flip): global writes none of it here.
 */
import type { mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import { LIVE_MOVE_STATES, MirrorState, Org, OrgHome, OrgMove, POSSession, PromotionHeld, ServerNode } from 'db/models'
import { forgetHome, homeOf } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { recordAuditEntry } from '../audit-log.service.js'
import { orgStateFor, presenceOfNodes } from '../node/node.service.js'
import { cloudRepointsFor } from '../desktop/repoint.service.js'
import { mirrorDeadLetterStatus } from '../replication/dead-letters.js'
import { dropMirrorBlobs, mirrorFilesStatus, placeFilesBack, type MirrorFilesStatus } from '../replication/mirror-blobs.js'
import { meetsMinimum } from '../desktop/version.js'
import { HOME_LINE_VERSION, homeDigests } from './home-digest.js'
import { TAKE_OVER_MASTER_VERSION, masterVersionOf } from './master-version.js'
import { digestMismatch, type Digests } from './move-bundle.js'
import { keepHeld, stillHeld, type HeldList } from './promotion-held.service.js'
import { MoveError, abortMove, type PreflightCheck } from './move.service.js'
import { oldCopyRemovedAt } from './old-copy.service.js'
import { ISSUED_SALE_FIELDS, issuedSale } from '../replication/issued-sales.js'
import { SALE_COLLECTIONS, SALE_IDS_MAX, type SaleIds } from './sale-ids.js'
import { endMemberInvitations } from '../identity/member-join.service.js'

type ObjectId = mongo.ObjectId

/** How old a master's health may be for it to count as live. */
const HEALTH_FRESH_MS = 3 * 60_000
/** A master that never froze the org for the move: given up after this. */
export const FREEZE_WAIT_MS = 30 * 60_000
/** A mirror that never drained: given up after this (files may be large; a slow uplink is slow). */
export const DRAIN_WAIT_MS = 6 * 3600_000
/** B31 (R10): while the digests of the sales' collections differ, the server is asked for their ids at most this often. */
export const SALES_ASK_EVERY_MS = 10 * 60_000
/** B31 (R10): the issued sales only this copy holds are named by their numbers, at most this many. */
const SALES_NAMED = 50
/** R12: the longest detail of a wait that is kept and answered. */
const WAIT_DETAIL_MAX = 500
/**
 * B41 (D10): the action that ends a move back whose server's complete ids show issued sales only lgrai.app's copy holds,
 * and its words. A server of an earlier release ignores the flag; its banner shows the detail, which ends with the words.
 */
export const KEPT_SALES_ACTION = 'import_kept_sales'
export const KEPT_SALES_WORDS = 'bring them into the server\'s books with its import of lgrai.app\'s kept sales, then move back again'

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v)) as unknown as ObjectId
const step = (name: string, ok = true, detail?: string) => ({ name, at: new Date(), ok, ...(detail ? { detail: detail.slice(0, 500) } : {}) })

/** FR-20.80 step 1. Every check, so the admin sees all of what stands in the way at once. */
export async function preflightMoveBack(orgId: string, allowMissingFiles = false): Promise<{ ok: boolean; checks: PreflightCheck[]; files: MirrorFilesStatus; nodeId: string | null }> {
  const org = oid(orgId)
  const checks: PreflightCheck[] = []
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, ...(detail ? { detail } : {}) })

  const home = await homeOf(org, { fresh: true })
  const nodeId = home.home === 'global' ? null : home.home
  add('home_master', !!nodeId && home.state === 'active', nodeId ? `the org is ${home.state} on its server` : 'the org already lives on lgrai.app')
  add('no_move', !(await OrgMove.exists({ orgId: org, state: { $in: [...LIVE_MOVE_STATES] } })), 'another move of this org is under way')

  const node: any = nodeId ? await ServerNode.findById(nodeId).lean() : null
  add('registered', !!node && node.status === 'active' && (node.orgIds ?? []).some((id: unknown) => String(id) === orgId), 'the server is not registered for this organisation')
  add('full', node?.linkLevel === 'full', `the server is linked at ${node?.linkLevel ?? 'nothing'}: a move back needs Full`)
  add('no_clone_alarm', !node?.cloneAlarm?.at, 'two machines answer as this server')
  const live = nodeId ? (await presenceOfNodes([nodeId])).get(nodeId) : undefined
  add('connected', !!live?.interactive && !!live?.bulk, 'the server is not connected on both of its sockets')
  const at = node?.health?.at ? new Date(node.health.at).getTime() : 0
  add('healthy', Date.now() - at <= HEALTH_FRESH_MS && node?.health?.api?.ok === true, at ? 'the server\'s API does not report healthy' : 'the server has sent no health report')
  // What the server itself says (its health, a minute old at most), and what its pages brought here.
  const tillsOpen = await POSSession.exists({ orgId: org, status: { $in: ['opening_control', 'open', 'closing_control'] } })
  add('no_till_open', node?.health?.api?.posOpen === 0 && !tillsOpen, node?.health?.api?.posOpen == null ? 'the server cannot say whether a till is open' : 'a till session is open on the server: close it first')
  add('no_fiscal_command', node?.health?.api?.fiscalInFlight === 0, 'a fiscal device is printing on the server, or the server cannot say')
  // B31 (R13): the server's own account of the org (`recordOrgState`, every minute). Its numbering locked means the site's
  // last numbers were never recorded there: that is answered at the server, before the org leaves it.
  const lock = node ? orgStateFor(node, orgId)?.numbering : undefined
  add('numbering_open', !lock, `legal numbering is locked on the server${lock?.since ? ` since ${new Date(lock.since).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}: a person records the last numbers issued at the site there first, then the move back can start`)

  const mirror: any = await MirrorState.findOne({ orgId: org }, { watermark: 1, reconcileRequired: 1, reconcile: 1 }).lean()
  // FR-20.70 (P3-7f): while a reconcile runs, the copy may still hold what the server deleted.
  const reconciling = !!mirror?.reconcileRequired || (!!mirror?.reconcile && !mirror.reconcile.doneAt)
  add('mirror_live', !!mirror && !reconciling, mirror ? 'the mirror is being made equal to the server again (the server lost the record of its changes)' : 'the server has not mirrored this organisation yet')
  // P3-2c: a document set aside is not on the copy, and the move back would wait for its digest for ever.
  const dead = await mirrorDeadLetterStatus(orgId)
  add('mirror_whole', dead.open === 0, `${dead.open} documents could not be written to lgrai.app's copy (the Servers page lists them)`)

  const files = await mirrorFilesStatus(orgId)
  const lost = files.missingOnMaster + files.failing
  add('files', lost === 0 || allowMissingFiles, `${lost} files are not on lgrai.app, and the server cannot send them`)
  return { ok: checks.every(c => c.ok), checks, files, nodeId }
}

/** Start the move back: global records it, and the master freezes the org on its next report (step 2). */
export async function startMoveBack(orgId: string, by: { id: string }, opts: { allowMissingFiles?: boolean } = {}) {
  const pre = await preflightMoveBack(orgId, !!opts.allowMissingFiles)
  if (!pre.ok || !pre.nodeId) throw new MoveError(409, 'preflight_failed', 'The move back cannot start yet.', { checks: pre.checks, files: pre.files })
  const org = oid(orgId)
  const home = await homeOf(org, { fresh: true })
  try {
    const move = await OrgMove.create({
      orgId: org, kind: 'to_global', state: 'freezing', from: pre.nodeId, to: 'global', epochFrom: home.epoch, epochTo: home.epoch + 1,
      startedBy: oid(by.id), startedAt: new Date(), allowMissing: [], allowMissingFiles: !!opts.allowMissingFiles,
      steps: [step('preflight', true, `${pre.checks.length} checks`), step('asked', true, `the server ${pre.nodeId} freezes the organisation`)],
    })
    logger.info({ orgId, nodeId: pre.nodeId, moveId: String(move._id) }, 'Move back: asked; the server freezes the organisation')
    return move.toObject()
  } catch (e: any) {
    if (e?.code === 11000) throw new MoveError(409, 'move_in_progress', 'Another move of this organisation is under way.')
    throw e
  }
}

export interface DrainReport {
  /** The org's journal head on the master, once its last writes are captured. */
  head: number
  journalEpoch?: number
  /** The master's `homeDigests`, sent once global asks for them (`need: 'digests'`). */
  digests?: Digests
  /** B31 (R10): the ids of the master's issued sales, sent with its digests once global asks for them (`need: 'sales'`). */
  sales?: SaleIds
}

export type DrainAnswer =
  | { ok: true; epoch: number; orgId: string; repoints?: Array<{ desktopId: string; instruction: string }> }
  | { ok: false; state: 'aborted'; error?: string }
  | ({ wait: 'pages'; watermark: number; head: number } & Waited)
  | ({ wait: 'files'; files: MirrorFilesStatus } & Waited)
  | { need: 'digests' }
  // R10: `need: 'sales'` asks for the ids of the issued sales in `of`. A server that does not know it reads `wait`.
  // B41 (D11): `action` names what brings the sales only lgrai.app's copy holds into the server's books; the move back has ended.
  | ({ wait: 'digests'; mismatch: string[]; need?: 'sales'; of?: string[]; action?: typeof KEPT_SALES_ACTION } & Waited)
  | { wait: 'placing' }

/** R12: since when the move waits on what the answer names, and the latest detail of it. A server of an earlier release ignores both. */
type Waited = { since?: string; detail?: string }

/** What the move waits on, since when it first did, and the latest detail of it (R12): returned for the answer. */
async function waitOn(m: any, on: string, detail?: string, now = new Date()): Promise<Waited> {
  const said = detail?.slice(0, WAIT_DETAIL_MAX)
  if (m.waiting?.on === on) {
    if (said !== undefined && said !== m.waiting.detail) await OrgMove.updateOne({ _id: m._id, state: { $in: ['freezing', 'copying'] }, 'waiting.on': on }, { $set: { 'waiting.detail': said } })
    const latest = said ?? m.waiting.detail
    return { since: (m.waiting.since ? new Date(m.waiting.since) : now).toISOString(), ...(latest ? { detail: latest } : {}) }
  }
  await OrgMove.updateOne({ _id: m._id, state: { $in: ['freezing', 'copying'] } }, { $set: { waiting: { on, since: now, ...(said ? { detail: said } : {}) } }, $push: { steps: step(`waiting_${on}`, true, detail) } })
  return { since: now.toISOString(), ...(said ? { detail: said } : {}) }
}

/** R10: the issued sales of the org in `colls` this copy holds and the server's ids lack, by their numbers here. */
async function salesOnlyHere(orgId: ObjectId, colls: string[], theirs: Record<string, string[]>) {
  const out = { count: 0, numbers: [] as string[] }
  for (const coll of colls.filter(c => Array.isArray(theirs[c]))) {
    const held = new Set(theirs[coll])
    for await (const doc of mongoose.connection.db!.collection(coll).find({ orgId }, { projection: ISSUED_SALE_FIELDS[coll] })) {
      const number = issuedSale(coll, doc)
      if (number === null || held.has(String(doc._id))) continue
      if (++out.count <= SALES_NAMED) out.numbers.push(number)
    }
  }
  return out
}

/**
 * R10: what the server's ids name, kept on the move (`salesOnlyHere`), or what an earlier answer named. Only an answer
 * to an ask counts, and one that says the server holds more than it sends names nothing.
 * L10: and only what was asked: ids of a collection not asked for name nothing, and more than `SALE_IDS_MAX` in all
 * are taken as `over`.
 */
async function namedSales(m: any, colls: string[], got: SaleIds | undefined, now: Date) {
  if (!got || !m.salesOnlyHere?.askedAt) return m.salesOnlyHere
  const asked: string[] = m.salesOnlyHere.of ?? colls
  const lists = Object.entries(got.ids ?? {})
  const all = lists.reduce((n, [, ids]) => n + (Array.isArray(ids) ? ids.length : 0), 0)
  const named = typeof got.over === 'number' || all > SALE_IDS_MAX ? { over: typeof got.over === 'number' ? got.over : SALE_IDS_MAX }
    : got.ids && lists.every(([coll]) => asked.includes(coll)) ? await salesOnlyHere(m.orgId, colls, got.ids) : {}
  const kept = { askedAt: m.salesOnlyHere.askedAt, ...(m.salesOnlyHere.of ? { of: m.salesOnlyHere.of } : {}), at: now, ...named }
  await OrgMove.updateOne({ _id: m._id, state: 'copying' }, { $set: { salesOnlyHere: kept } })
  return kept
}

/** R10: lgrai.app asks for the ids at most once in `SALES_ASK_EVERY_MS`; claimed, so two answers never both ask. */
async function askForSales(m: any, of: string[], now: Date): Promise<boolean> {
  const due = { $or: [{ 'salesOnlyHere.askedAt': { $exists: false } }, { 'salesOnlyHere.askedAt': { $lte: new Date(now.getTime() - SALES_ASK_EVERY_MS) } }] }
  return (await OrgMove.updateOne({ _id: m._id, state: 'copying', ...due }, { $set: { 'salesOnlyHere.askedAt': now, 'salesOnlyHere.of': of } })).modifiedCount === 1
}

/**
 * The detail of a digest wait: the collections that differ, and the issued sales only this copy holds, once named.
 * B41 (D10): with an action's words, they end it within its bounds, and the numbers that do not fit are counted.
 */
function digestDetail(bad: string[], named?: { count?: number; numbers?: string[] }, words?: string): string {
  const numbers = named?.numbers ?? []
  const count = named?.count ?? 0
  if (!count || !numbers.length) return bad.join(', ')
  const said = (shown: number) => {
    const more = count - shown
    return `${bad.join(', ')}; issued sales lgrai.app holds and the server does not: ${numbers.slice(0, shown).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  }
  if (!words) return said(numbers.length)
  const tail = `; ${words}`
  let shown = numbers.length
  while (shown > 1 && said(shown).length + tail.length > WAIT_DETAIL_MAX) shown--
  return `${said(shown).slice(0, WAIT_DETAIL_MAX - tail.length)}${tail}`
}

/**
 * The master is frozen and has captured its last writes (FR-20.80 step 2): what global still waits
 * for, or the flip's outcome once it ran. Sent again on every one of the master's ticks.
 */
export async function drained(nodeId: string, moveId: string, report: DrainReport, now = new Date()): Promise<DrainAnswer> {
  const m: any = await OrgMove.findOne({ _id: oid(moveId), kind: 'to_global', from: nodeId }).lean()
  if (!m) throw new MoveError(404, 'not_found', 'No such move back for this server.')
  // Signed afresh on every answer: they last 30 days, and the master may ask again after a restart.
  if (m.state === 'done') return { ok: true, epoch: m.epochTo, orgId: String(m.orgId), repoints: await cloudRepointsFor(String(m.orgId), m.epochTo) }
  if (m.state === 'aborted') return { ok: false, state: 'aborted', ...(m.error ? { error: m.error } : {}) }
  if (m.state === 'verifying') return { wait: 'placing' }
  if (!Number.isSafeInteger(report?.head) || report.head < 0) throw new MoveError(422, 'bad_report', 'A drain report names the journal head.')
  if (m.state === 'freezing') {
    await OrgMove.updateOne({ _id: m._id, state: 'freezing' }, { $set: { state: 'copying', drainedAt: new Date(), head: report.head, ...(report.journalEpoch ? { journalEpoch: report.journalEpoch } : {}) }, $push: { steps: step('frozen', true, `journal head ${report.head}`) } })
  } else if (report.head !== m.head) {
    await OrgMove.updateOne({ _id: m._id }, { $set: { head: report.head } })
  }

  // The mirror holds every page up to the frozen head, of the same journal.
  const st: any = await MirrorState.findOne({ orgId: m.orgId }, { watermark: 1, journalEpoch: 1 }).lean()
  const watermark = st?.watermark ?? 0
  if (watermark < report.head || (report.journalEpoch && st?.journalEpoch && st.journalEpoch !== report.journalEpoch)) {
    return { wait: 'pages', watermark, head: report.head, ...(await waitOn(m, 'pages', `${watermark} of ${report.head}`, now)) }
  }
  // Every file its rows name, or every one the server can still send when the admin left the rest.
  const files = await mirrorFilesStatus(String(m.orgId))
  if (!files.complete && (!m.allowMissingFiles || files.waiting + files.arriving > 0)) {
    return { wait: 'files', files, ...(await waitOn(m, 'files', `${files.held} of ${files.referenced}`, now)) }
  }
  if (!report.digests) return { need: 'digests' }
  // ⚠ Order-insensitive, over the home's parts: the mirror orders split documents its own way.
  const ours = await homeDigests(mongoose.connection.db!, m.orgId)
  const bad = digestMismatch(ours, report.digests)
  if (bad.length) {
    // R10: where sales' collections differ, the issued sales this copy holds and the server lacks are named from the
    // difference itself: the server's ids of its own, asked for in this answer.
    const sales = bad.filter(c => SALE_COLLECTIONS.includes(c))
    const named = sales.length ? await namedSales(m, sales, report.sales, now) : undefined
    // B41 (D11): this report's complete ids show sales only this copy holds. Neither side can bring them into the
    // server's books while it is frozen, so the move back ends at once, its detail and its error naming the action.
    if (report.sales?.ids && named?.over === undefined && named?.count > 0) {
      const waited = await waitOn(m, 'digests', digestDetail(bad, named, KEPT_SALES_WORDS), now)
      await abortMove(String(m._id), `the mirror cannot catch up (digests: ${digestDetail(bad, named)}); ${KEPT_SALES_WORDS}`).catch((e: unknown) => logger.warn({ moveId, err: String(e) }, 'Move back: it was over before it could end at once'))
      return { wait: 'digests', mismatch: bad, action: KEPT_SALES_ACTION, ...waited }
    }
    const waited = await waitOn(m, 'digests', digestDetail(bad, named), now)
    if (sales.length && !report.sales && (await askForSales(m, sales, now))) return { wait: 'digests', mismatch: bad, need: 'sales', of: sales, ...waited }
    return { wait: 'digests', mismatch: bad, ...waited }
  }
  // B31: what was found equal is kept, with its line's version: a later move to this server proves its
  // old copy against it. Ours, which equal the server's count for count, and carry nothing else it sent.
  // And the release the server reports as it leaves: one below the take-over's keeps no record of its copy.
  const at = new Date()
  const release = masterVersionOf(await ServerNode.findById(nodeId, { health: 1, versions: 1 }).lean())
  const verified = { digests: ours, at, lineVersion: HOME_LINE_VERSION, ...(release ? { serverReleaseWhenLeft: String(release).slice(0, 40) } : {}) }
  await OrgMove.updateOne({ _id: m._id, state: 'copying' }, { $set: { state: 'verifying', verifiedAt: at, verified }, $unset: { waiting: '' }, $push: { steps: step('verified', true, `${Object.keys(report.digests).length} collections equal, ${files.held} files`) } })
  logger.info({ orgId: String(m.orgId), moveId, head: report.head }, 'Move back: the mirror holds everything; its files go back in place')
  return { wait: 'placing' }
}

/**
 * The scheduler's tick for moves back: a verified one gets its files put back and its flip; one whose
 * master never froze, or whose mirror never drained, is given up. Each transition claimed by a
 * conditional update, so two pods never run one twice.
 */
export async function moveBackTick(now = new Date(), hooks: { flippedBack?: (nodeId: string, orgId: string) => void } = {}): Promise<number> {
  let acted = 0
  for (const m of (await OrgMove.find({ kind: 'to_global', state: { $in: ['freezing', 'copying'] } }).lean()) as any[]) {
    const since = m.state === 'freezing' ? m.startedAt : m.drainedAt ?? m.startedAt
    const limit = m.state === 'freezing' ? FREEZE_WAIT_MS : DRAIN_WAIT_MS
    if (now.getTime() - new Date(since).getTime() > limit) {
      await abortMove(String(m._id), m.state === 'freezing' ? 'the server never froze the organisation' : `the mirror never caught up (${m.waiting?.on ?? 'unknown'}: ${m.waiting?.detail ?? ''})`).catch(() => {})
      acted++
    }
  }
  for (;;) {
    // A placement that died half-way is taken again after ten minutes; it is idempotent. A promotion
    // (FR-20.81, `promote.service.ts`) comes here verified, and flips the same way.
    const m: any = await OrgMove.findOneAndUpdate(
      { kind: { $in: ['to_global', 'promote'] }, state: 'verifying', $or: [{ placingAt: { $exists: false } }, { placingAt: { $lt: new Date(now.getTime() - 10 * 60_000) } }] },
      { $set: { placingAt: now } },
      { new: true },
    ).lean()
    if (!m) break
    acted++
    try {
      const placed = await placeFilesBack(String(m.orgId))
      if (placed.missing && !m.allowMissingFiles) throw new Error(`${placed.missing} files are not on lgrai.app to put back`)
      await OrgMove.updateOne({ _id: m._id }, { $set: { placed: { placed: placed.placed, present: placed.present, missing: placed.missing } }, $push: { steps: step('files_placed', true, `${placed.placed} placed, ${placed.present} already there, ${placed.missing} left behind, ${placed.conflicts} conflicting rows`) } })
      if (await flip(m)) {
        hooks.flippedBack?.(m.from, String(m.orgId))
        // Every file is where its row says now: the content store has done its work.
        const dropped = await dropMirrorBlobs(String(m.orgId)).catch(() => 0)
        // A promotion has no other side to write it down: the org's trail is here from now on.
        if (m.kind === 'promote') {
          await recordAuditEntry({
            orgId: String(m.orgId), userId: String(m.startedBy), action: 'update', module: 'admin',
            entityType: 'org_move', entityId: String(m._id), entityName: 'promotion of lgrai.app\'s copy',
            changes: [
              { field: 'home', oldValue: m.from, newValue: 'global' },
              { field: 'evidence', oldValue: null, newValue: `${m.evidence?.hardware}, tills disconnected, silent since ${m.evidence?.silenceSince ? new Date(m.evidence.silenceSince).toISOString() : 'never seen'}` },
              { field: 'lossFrom', oldValue: null, newValue: m.lossFrom ? new Date(m.lossFrom).toISOString() : null },
            ],
          })
        }
        logger.info({ orgId: String(m.orgId), nodeId: m.from, epoch: m.epochTo, blobs: dropped }, m.kind === 'promote'
          ? 'Promotion: lgrai.app\'s copy is the organisation\'s home; legal numbering waits for the site\'s last numbers'
          : 'Move back: lgrai.app is the organisation\'s home again')
      }
    } catch (e: any) {
      logger.error({ moveId: String(m._id), err: e?.message ?? String(e) }, 'Move back: the files could not be put back')
      await abortMove(String(m._id), `the files could not be put back: ${e?.message ?? e}`).catch(() => {})
    }
  }
  return acted
}

/**
 * FR-20.80 steps 4–6, in one transaction that first claims the move: a flip that lost to an abort, or
 * a second one, changes nothing.
 */
async function flipBack(m: any, held: HeldList | null = null): Promise<'flipped' | 'lost' | 'moved'> {
  const session = await mongoose.startSession()
  let flipped = 'lost' as 'flipped' | 'lost' | 'moved'
  try {
    await session.withTransaction(async () => {
      flipped = 'lost'
      const now = new Date()
      const promoted = m.kind === 'promote'
      // #1691: a page arrived since the list was made, so it lacks what that page brought.
      if (held && !(await stillHeld(m.orgId, held, session))) {
        flipped = 'moved'
        return
      }
      const claimed = await OrgMove.updateOne({ _id: m._id, state: 'verifying' }, { $set: { state: 'done', endedAt: now, ...(held ? { held: { at: held.at, documents: held.documents, list: held.list } } : {}) }, $push: { steps: { $each: [step('flip', true, `epoch ${m.epochTo}, home lgrai.app${promoted ? ', legal series frozen' : ''}`), step('done')] } } }, { session })
      if (!claimed.modifiedCount) return
      // ⚠ A promotion freezes the legal series in the same write: from the flip on, global could
      // otherwise issue a number the lost site already gave another customer (FR-20.81).
      const frozen = promoted ? { seriesFrozen: { since: now, reason: 'promoted', moveId: String(m._id) } } : {}
      await OrgHome.updateOne({ orgId: m.orgId }, { $set: { home: 'global', epoch: m.epochTo, state: 'active', since: now, changedBy: String(m.startedBy), ...frozen } }, { session, upsert: true })
      await Org.collection.updateOne({ _id: m.orgId }, { $set: { homeEpochHighWater: m.epochTo } }, { session })
      // No more pages: the org is written here again.
      await mongoose.connection.db!.collection('mirror_state').deleteOne({ orgId: m.orgId }, { session })
      // B40 (mend 5): no server takes a member's join now: its open invitations end.
      await endMemberInvitations(m.orgId, session)
      flipped = 'flipped'
    })
  } finally {
    await session.endSession()
  }
  if (flipped === 'flipped') forgetHome(m.orgId)
  return flipped
}

/**
 * The flip of a move back, or of a promotion with the list of what lgrai.app held (#1691), made again when a page
 * arrived meanwhile. ⚠ A promotion never fails for its list: after three tries it flips without one.
 */
async function flip(m: any): Promise<boolean> {
  if (m.kind === 'promote') {
    for (let i = 0; i < 3; i++) {
      const held = await keepHeld(m)
      if (!held) break
      const flipped = await flipBack(m, held)
      if (flipped !== 'moved') return flipped === 'flipped'
      await PromotionHeld.deleteMany({ moveId: m._id, list: held.list })
    }
  }
  return (await flipBack(m)) === 'flipped'
}

/** Why a move to a server that held the org before is no take-over (B31). */
export type TenureEndCode = 'no_record' | 'ended_in_promotion' | 'digests_not_kept' | 'tenure_open'

/** What a confirmed move back verified, as a take-over carries it to the server (B31). */
export interface VerifiedCopy {
  digests: Digests
  at: Date
  /** `HOME_LINE_VERSION` of the cloud that verified them: a server whose line is another refuses. */
  lineVersion: number
}

export type TenureEnd =
  | { kind: 'plain' }
  | { kind: 'take_over'; moveBackId: string; epoch: number; verified: VerifiedCopy }
  | { kind: 'refused'; code: TenureEndCode; reason: string }

/**
 * K4: each refusal of the record is permanent: a new move is refused the same way for as long as the server keeps
 * its old copy. Its words name the way on, which is the removal of that copy on the server's own Server page,
 * except after a promotion: a server fences the organisation when it learns of the promotion, and the removal
 * refuses a fenced home, so those words say only that the server cannot take the organisation again.
 */
const WAY_ON = "An administrator of the organisation can remove the old copy on the server's own Server page (a server whose page does not offer that must be updated first); a new move to it is then a plain one"
const KEEPS = 'this server keeps an old copy of the organisation that it cannot take over'
export const TENURE_REFUSED: Readonly<Record<TenureEndCode, string>> = {
  no_record: `${KEEPS}: lgrai.app moved the organisation to this server and has no record of that time ending. ${WAY_ON}`,
  ended_in_promotion: `${KEEPS}: its time as the organisation's home ended when lgrai.app's copy was promoted, so its copy may hold what lgrai.app never received. An old copy left by a promotion cannot be removed on the server's Server page, so this server cannot take the organisation again in this release`,
  digests_not_kept: `${KEEPS}: when the organisation moved back from it, lgrai.app, or the release the server ran then, kept no record of what its copy held, so the copy cannot be proven unchanged. ${WAY_ON}`,
  tenure_open: `${KEEPS}: the organisation moved to this server again after its last move back, and lgrai.app has no record of that time ending. ${WAY_ON}`,
}

/**
 * B31: is a move of the org to `nodeId` a take-over of the read-only copy its last move back left there, a
 * plain move, or refused? From lgrai.app's record alone (`org_moves`), so it is said before anything freezes.
 *
 * A take-over: the latest end of this server's time as the org's home is a move back that reached `done`
 * (which only equal digests lead to), no move to this server ended after it, and the move back kept what it
 * verified. Nothing of this server on record is a plain move: what the server holds, its import decides.
 * Moves to other servers, and moves that were aborted, are not this server's time.
 *
 * ⚠ The server's release when it left decides too, by numbers: one below `TAKE_OVER_MASTER_VERSION` kept no
 * record of its copy, and updating it brings none back. Refused here, the org never freezes for a move whose
 * server would refuse it after the freeze.
 */
export async function tenureEnd(orgId: string, nodeId: string): Promise<TenureEnd> {
  const org = oid(orgId)
  const latest = (q: Record<string, unknown>) => OrgMove.findOne({ orgId: org, state: 'done', ...q }).sort({ endedAt: -1, startedAt: -1 }).lean()
  const end: any = await latest({ from: nodeId, kind: { $in: ['to_global', 'promote'] } })
  const start: any = await latest({ to: nodeId, kind: 'to_master' })
  const refused = (code: TenureEndCode): TenureEnd => ({ kind: 'refused', code, reason: TENURE_REFUSED[code] })
  const endOf = (m: any) => new Date(m.endedAt ?? m.startedAt).getTime()
  // B42: the server said its administrator removed its old copy, and lgrai.app heard it after the latest move to
  // this server and the latest move from it ended: nothing of the org is left there. A later move to it that
  // finishes makes the word old, and the next move back leaves a copy that counts again.
  const removed = await oldCopyRemovedAt(orgId, nodeId)
  if (removed && [end, start].every(m => !m || removed.getTime() > endOf(m))) return { kind: 'plain' }
  if (!end) return start ? refused('no_record') : { kind: 'plain' }
  if (start && endOf(start) > endOf(end)) return refused('tenure_open')
  if (end.kind === 'promote') return refused('ended_in_promotion')
  const v = end.verified
  if (!v?.digests || !Number.isSafeInteger(v.lineVersion) || !meetsMinimum(v.serverReleaseWhenLeft, TAKE_OVER_MASTER_VERSION)) return refused('digests_not_kept')
  return { kind: 'take_over', moveBackId: String(end._id), epoch: end.epochTo, verified: { digests: v.digests, at: v.at, lineVersion: v.lineVersion } }
}
