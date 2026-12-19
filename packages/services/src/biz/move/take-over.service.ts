/**
 * B31 (FR-20.80): a take-over, a second move to this server after a confirmed move back from it (see `takeOver`).
 * The move worker (`move-worker.service.ts`) hands such a move here from `takeCopy`, and keeps the phases, the
 * downloads and the import that both kinds of move share.
 */
import { config } from 'config'
import { mongoose } from 'db/connection'
import { DesktopEnrollmentCode, DesktopEnrollmentKey, NodeState, OrgHome, ReplOrg } from 'db/models'
import { forgetHome, thisNode } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { masterSealKey } from '../node/node-seal-key.js'
import { digestMismatch } from './move-bundle.js'
import { HOME_LINE_VERSION, homeDigests } from './home-digest.js'
import {
  NO_COPY, carried, discardOrg, downloadBoth, downloadsOf, failureCode, finishEnding, giveRowBack, importCopy, keptOf, key, oid, phaseOf,
  removeDownloads, report, sendCopied, setPhase, type Call, type MoveView, type ObjectId, type Paths, type Phase, type TakeOver,
} from './move-worker.service.js'

/**
 * K4: every refusal of a take-over, by what a new move to this server can do. `permanent`: a new move is refused the
 * same way for as long as the old copy is there, so its words name the way on: an administrator of the organization
 * removes the old copy on the server's own Server page, and a new move to this server is then a plain one.
 * `retryable`: it can pass (the seal key arrives, the download comes whole, the error passes), so its words say
 * what happened and that nothing was removed, and never the removal.
 */
export const TAKE_OVER_REFUSALS = {
  home_row: 'permanent',
  no_record: 'permanent',
  not_left: 'permanent',
  no_digests: 'permanent',
  records_differ: 'permanent',
  line_version: 'permanent',
  copy_changed: 'permanent',
  no_seal_key: 'retryable',
  download: 'retryable',
  error: 'retryable',
  // K9: refused before the path is chosen (`takeCopy`), a plain move's as well, a re-seed's before it freezes the org
  // (`reseedHere`), a move back's before it freezes the org (`moveBack`), and a promotion's before its fence and its
  // export (`fenceHere`, `exportFenced`); a new move with ids passes.
  malformed_id: 'retryable',
} as const satisfies Readonly<Record<string, 'permanent' | 'retryable'>>

export type TakeOverRefusalCode = keyof typeof TAKE_OVER_REFUSALS

/** What a refusal of a take-over says it left, by its kind (K4), and for a permanent one the way on. */
export function refusalWords(code: TakeOverRefusalCode): string {
  return TAKE_OVER_REFUSALS[code] === 'permanent'
    ? "nothing was removed. An administrator of the organization can remove this server's old copy on the server's own Server page; a new move to this server is then a plain one"
    : 'nothing was removed'
}

type Refusal = { code: TakeOverRefusalCode; why: string }

/**
 * A take-over refused before its licence. `frozen`: after this take-over froze the row, which goes back to what the
 * move back left; a row it never froze is not touched. The copy itself was not touched either way.
 */
async function refuseTakeOver(call: Call, m: MoveView, { code, why }: Refusal, frozen = false): Promise<void> {
  // lgrai.app takes 500 characters of a reason (`/moves/:id/failed`): the cause is cut, never what it leaves.
  const words = refusalWords(code)
  const reason = `${why.slice(0, 500 - words.length - 2)}: ${words}`
  if (frozen) {
    // R1: a refusal and the licence each leave `takingOver` by a conditional write, so one writer wins that phase. A
    // refusal whose write finds the phase gone (another process here wrote `removing` first) puts nothing back and
    // reports nothing.
    const r = await NodeState.updateOne(
      { _id: key(m.id), 'value.phase': 'takingOver', 'value.takeOver.moveBackId': m.takeOver!.moveBackId },
      { $set: { value: { phase: 'refused', at: new Date(), code, reason, takeOver: m.takeOver, pending: true } } },
    )
    if (!r.modifiedCount) {
      logger.warn({ orgId: m.orgId, moveId: m.id, code }, 'Take-over: another process here went on past this refusal; it puts nothing back')
      return
    }
    await finishEnding(call, m, { phase: 'refused', reason, takeOver: m.takeOver })
  } else {
    // A report that fails leaves the phase as it was: the next round decides again and says it again.
    await report(call, m.id, 'failed', { reason })
    await setPhase(m.id, 'refused', { code, reason, takeOver: m.takeOver })
  }
  logger.warn({ orgId: m.orgId, moveId: m.id, code, reason }, 'Take-over: refused here')
}

/**
 * R4: why this server's own records do not agree with lgrai.app's about the move back `T` names, or null. The
 * home row is exactly what that move back left here (`leave`), and this server's record of that move back ended
 * in leaving, with the digests lgrai.app verified. A cloud that lost a move from its record (restored from its own
 * backup) names an earlier move back than the row here was left by.
 */
async function notWhatTheMoveBackLeft(home: any, T: TakeOver): Promise<Refusal | null> {
  if (home?.home !== 'global' || home.state !== 'active' || home.epoch !== T.epoch) {
    return { code: 'home_row', why: `the home record here is ${home ? `${home.home} (${home.state}) at epoch ${home.epoch}` : 'missing'}, not the one lgrai.app's move back left at epoch ${T.epoch}` }
  }
  const back = await phaseOf(String(T.moveBackId))
  const of = `this server's record of the move back ${T.moveBackId}`
  if (!back) return { code: 'no_record', why: `this server has no record of lgrai.app's move back ${T.moveBackId}` }
  if (back.phase !== 'left') return { code: 'not_left', why: `${of} ended in ${back.phase}, not in leaving` }
  if (!back.digests) return { code: 'no_digests', why: `${of} holds no proof of what it left, because that move back ran on an older release` }
  const bad = digestMismatch(back.digests, T.digests ?? {})
  if (bad.length) return { code: 'records_differ', why: `${of} differs from lgrai.app's in ${bad.join(', ')}` }
  return null
}

/**
 * B31 (FR-20.80): a second move to this server after a confirmed move back from it. The copy that move back left
 * is still here, read-only, and lgrai.app's move carries what it verified then. This server removes that copy only
 * on its own evidence (R1, R4), in this order: its own records agree with lgrai.app's -> phase `takingOver` -> the
 * freeze, by a conditional update -> the version of the digest's line (R5) -> the first proof -> both downloads ->
 * the second proof -> the licence (`removing`) -> the removal and the import. Before the licence anything else is
 * refused in its own words, the row goes back to what the move back left, and nothing is removed.
 */
export async function takeOver(call: Call, m: MoveView, T: TakeOver): Promise<void> {
  const orgId = oid(m.orgId)
  const home: any = await OrgHome.findOne({ orgId }).lean()
  const at = await phaseOf(m.id)
  // Frozen by this move already: a restart, or a later round of the same take-over.
  const ours = home?.home === thisNode() && home.state === 'frozen' && home.epoch === m.epochTo && at?.takeOver?.moveBackId === T.moveBackId
  // Past its licence nothing is proven again and nothing is put back as the move back left it: the old copy may be
  // partly gone. Frozen for this move, it is replaced; given back to lgrai.app, the take-over failed here (R6).
  if (at?.licence) return ours ? replaceOldCopy(call, m, at) : endedPastTheLicence(call, m, at)
  if (!ours) {
    const refusal = await notWhatTheMoveBackLeft(home, T)
    if (refusal) return refuseTakeOver(call, m, refusal)
    // The note first, then the freeze: a stop between the two finds the row as the move back left it, and starts again.
    // R1: the note never replaces a phase that carries the licence. A process here that read the row before another
    // one wrote the licence finds that phase, and stops as the loser of the licence does: it writes, removes and says
    // nothing more. Its upsert then does not match the row and fails on the row's key: that error, and no other.
    const noted = await NodeState.updateOne(
      { _id: key(m.id), 'value.licence': { $exists: false } },
      { $set: { value: { phase: 'takingOver', at: new Date(), people: [], takeOver: T } } },
      { upsert: true },
    ).then(() => true, (e: any) => {
      if (e?.code === 11000) return false
      throw e
    })
    if (!noted) {
      logger.warn({ orgId: m.orgId, moveId: m.id }, 'Take-over: another process here holds its licence; this one stops')
      return
    }
    const r = await OrgHome.updateOne({ orgId, home: 'global', state: 'active', epoch: T.epoch }, { $set: { home: thisNode(), epoch: m.epochTo, state: 'frozen', since: new Date() } })
    forgetHome(orgId)
    // Changed since it was read: frozen by another process of this server for this move, or by something the next round refuses.
    if (!r.modifiedCount) return
    logger.info({ orgId: m.orgId, moveId: m.id, moveBackId: T.moveBackId }, 'Take-over: the copy the move back left is frozen for this move')
  }
  // R2a, as a re-seed does: no page continues the old tenure's chain. Again on a round that resumes after the freeze.
  await ReplOrg.collection.updateOne({ orgId }, { $set: { pages: [] } })
  const paths = downloadsOf(m)
  try {
    let outcome: Refusal | 'licensed' | 'elsewhere'
    try {
      outcome = await proveTwice(call, m, T, paths)
    } catch (e: any) {
      // Before the licence a failure is refused like the rest: the row goes back, and the copy stays whole.
      outcome = { code: 'error', why: String(e?.message ?? e) }
    }
    // Another process of this server won the phase `removing`: this one stops.
    if (outcome === 'elsewhere') return
    if (outcome !== 'licensed') return await refuseTakeOver(call, m, outcome, true)
    await replaceOldCopy(call, m, (await phaseOf(m.id))!, paths)
  } finally {
    await removeDownloads(paths)
  }
}

/**
 * Before the licence (R1, R5): the version of the digest's line, the first proof (an early refusal only), the seal
 * key, both downloads with their hashes, the second proof, and then the licence. A refusal, or which process holds it.
 */
async function proveTwice(call: Call, m: MoveView, T: TakeOver, paths: Paths): Promise<Refusal | 'licensed' | 'elsewhere'> {
  const orgId = oid(m.orgId)
  // Digests made by another version of the line would make an unchanged copy look changed.
  if (T.lineVersion !== HOME_LINE_VERSION) {
    const why = `lgrai.app verified the move back's copy with digest line version ${T.lineVersion}, and this server reads its copy with line version ${HOME_LINE_VERSION}: the two cannot be compared`
    return { code: 'line_version', why }
  }
  const changed = await copyChanged(orgId, T)
  if (changed) return changed
  if (!(await masterSealKey()) || !config.node.id) return { code: 'no_seal_key', why: 'this server has no seal key or node id yet' }
  // What replaces the copy, downloaded and checked while the copy is still whole.
  try {
    await downloadBoth(call, m, paths)
  } catch (e: any) {
    return { code: 'download', why: `the copy did not arrive whole: ${e?.message ?? e}` }
  }
  // The second proof: the copy as it is at the licence, not as it was before the downloads.
  const since = await copyChanged(orgId, T)
  if (since) return since
  if (!(await writeTakeOverLicence(m.id, T))) return 'elsewhere'
  logger.info({ orgId: m.orgId, moveId: m.id, moveBackId: T.moveBackId }, 'Take-over: the old copy is proven twice; it may be removed')
  return 'licensed'
}

/**
 * After the licence (R1): the old copy goes, with the credentials delivered for it, and lgrai.app's takes its place.
 * No person goes (people are shared, and this move added none before its import) and no file (R3): a file the move
 * back left is named again by lgrai.app's copy. A round that resumes here downloads the copy again. A failure from
 * here leaves the org empty (R6): its row goes back to lgrai.app's, never deleted, and the move's error says so.
 */
async function replaceOldCopy(call: Call, m: MoveView, at: Phase, downloaded?: Paths): Promise<void> {
  const orgId = oid(m.orgId)
  const carry = carried(at)
  const held = { people: at.people ?? [] }
  const paths = downloaded ?? downloadsOf(m)
  try {
    if (!downloaded) await downloadBoth(call, m, paths)
    const seal = await masterSealKey()
    if (!seal || !config.node.id) throw new Error('this server has no seal key or node id')
    // R2c: a kept import the old tenure asked for and did not finish ends here, with why: it would go on in lgrai.app's
    // copy once the org is home again. Its kept copy stays in its file.
    await NodeState.updateMany(
      { _id: { $regex: '^kept-import:' }, 'value.orgId': m.orgId, 'value.state': { $in: ['requested', 'running'] } },
      { $set: { 'value.state': 'done', 'value.doneAt': new Date(), 'value.leaseUntil': null, 'value.error': `ended by the take-over of the copy of the move back ${at.takeOver!.moveBackId}, which replaced the books it was for; what it kept is still in its file here` } },
    )
    // R2d: this server's own desktop enrollment keys and codes of the org (node-local, never in a copy) are credentials
    // into it: they go with the old copy. Raw, as the org is frozen here and the write guard refuses its writes.
    await DesktopEnrollmentKey.collection.deleteMany({ orgId })
    await DesktopEnrollmentCode.collection.deleteMany({ orgId })
    const removed = await discardOrg(orgId, held.people)
    logger.info({ orgId: m.orgId, moveId: m.id, documents: removed }, 'Take-over: the old copy is removed')
    await importCopy(m, held, paths, seal, carry)
  } catch (e: any) {
    const reason = `${String(e?.message ?? e).slice(0, 500 - NO_COPY.length - 2)}: ${NO_COPY}`
    // K7c: what the import kept before it failed stays in its folder; the record and the log say what, once.
    const kept = await keptOf(m)
    logger.error({ orgId: m.orgId, moveId: m.id, err: e?.message ?? String(e), ...(kept && { keptFiles: kept.count, keptIn: kept.folder }) }, 'Take-over: failed after its licence; the org is emptied here')
    // In this order: a stop before the row goes back finds the move frozen here and resumes; one after it says it again.
    await discardOrg(orgId, held.people)
    // #1387: a copy refused for its personal data says so by code too, kept for each later report.
    const code = failureCode(e)
    await setPhase(m.id, 'failed', { people: held.people, reason, ...code, ...carry, ...(kept && { keptFiles: kept }) })
    await giveRowBack(m, at.takeOver!)
    await report(call, m.id, 'failed', { reason, ...code })
  } finally {
    if (!downloaded) await removeDownloads(paths)
  }
  await sendCopied(call, m)
}

/** Past its licence with its row given back: the take-over failed here, and lgrai.app hears so until it ends the move. */
async function endedPastTheLicence(call: Call, m: MoveView, at: Phase): Promise<void> {
  if (at.phase === 'failed' && at.reason) await report(call, m.id, 'failed', { reason: at.reason, ...(at.code && { code: at.code }) })
}

/**
 * A proof (R1): the old copy as it is now, against what lgrai.app verified at the move back. A copy written to since
 * (by a shell, a hand-run script, a restore: the home gate refuses the app) may hold what lgrai.app does not.
 */
async function copyChanged(orgId: ObjectId, T: TakeOver): Promise<Refusal | null> {
  const bad = digestMismatch(await homeDigests(mongoose.connection.db!, orgId), T.digests ?? {})
  return bad.length ? { code: 'copy_changed', why: `the copy this server kept since the move back changed in ${bad.join(', ')}: it may hold what lgrai.app does not` } : null
}

/**
 * R1, the licence: the phase `removing`, written after both proofs; only a phase that carries it lets anything of
 * the old copy be removed. It is a conditional write out of `takingOver`: one writer wins the phase `removing`, and
 * a round that finds it written does not write it again. It keeps the rest of the phase (`takeOver`, `people`).
 */
export async function writeTakeOverLicence(moveId: string, T: Pick<TakeOver, 'moveBackId'>): Promise<boolean> {
  const at = new Date()
  const r = await NodeState.updateOne(
    { _id: key(moveId), 'value.phase': 'takingOver', 'value.takeOver.moveBackId': T.moveBackId },
    { $set: { 'value.phase': 'removing', 'value.at': at, 'value.licence': { at } } },
  )
  return r.modifiedCount === 1
}
