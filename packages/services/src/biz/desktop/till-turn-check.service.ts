import { DesktopRollout, type IDesktopRollout, type IRolloutCheck, type IRolloutCheckResult } from 'db/models'
import { logger } from '../../logger/logger.js'
import { parseVersion } from './version.js'
import { sameVersion } from './till-turn-crash.service.js'
import { stopFor } from './till-turn-crashes.js'
import { checkGoesOn } from './till-turn-left.js'
import { TRIES, dropDeviceProof, listed, passProof, recordOf, same, turnFree, waitersOf, writeIf, type Till } from './till-turn.service.js'

/**
 * FR-20.128 (B57), "The check after an update": what a till's shell found after its update (`updateCheck` on
 * `PUT /api/desktop/v1/self`), kept on the version's rollout for the Desktops page, and what follows from it
 * (`docs/architecture/the-turn-protocol.md`, section 4, "The check after an update").
 *
 * - **With a turn**, `proven` and `back` move it by the word `verdict`, as built: this keeps the check, and stops the
 *   rollout at `back` whichever comes first. `printer_owed` and `held` have no word: the turn ends here, in the same write.
 * - **Without one** (a shell from before the turn installed the version, row 71), or after a turn that `printer_owed` or
 *   `held` ended, the check alone moves the rollout. `back` keeps the hold as a turn at `failed`, told by `own_turn`, so
 *   the till goes back inside it.
 * - ⚠ **A check of another turn than the one the till holds now is acknowledged and acted on in nothing** (row 90).
 * - ⚠ **Acknowledged only once stored**: not while its own turn has not said `started`, nor when the record changed under
 *   every try. The shell says it again until it is.
 */

const OUTCOMES = new Set(['proven', 'back', 'printer_owed', 'held'])
const RESULTS = new Set(['passed', 'failed', 'not_made'])
const DEVICES_MAX = 16

type Said = Omit<IRolloutCheck, 'desktopId' | 'at' | 'goneOn'> & { version: string }

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
function resultOf(v: unknown): IRolloutCheckResult | null {
  const x = v as { result?: unknown; reason?: unknown } | null | undefined
  if (!RESULTS.has(x?.result as string)) return null
  const reason = text(x?.reason, 40)
  return { result: x!.result as IRolloutCheckResult['result'], ...(reason ? { reason } : {}) }
}

/** The check as this hub can read it, or null: never a reason to refuse the report that carries it. A reason it does not know is kept as text. */
export function normalizeUpdateCheck(raw: unknown): Said | null {
  const x = raw as Record<string, any> | null | undefined
  const id = text(x?.id, 64)
  const version = text(x?.version, 40)
  const [page, bridge, printer] = ['page', 'bridge', 'printer'].map(k => resultOf(x?.checks?.[k]))
  if (!x || !id || !version || !parseVersion(version) || !OUTCOMES.has(x.outcome) || !page || !bridge || !printer) return null
  const devices = (Array.isArray(x.devices) ? x.devices : []).slice(0, DEVICES_MAX).flatMap((d: any) => {
    const [dId, b, p] = [text(d?.id, 64), resultOf(d?.bridge), resultOf(d?.printer)]
    return dId && b && p ? [{ id: dId, bridge: b, printer: p }] : []
  })
  const [turn, from, said] = [text(x.turn, 64), text(x.from, 40), text(x.at, 40)]
  return { id, version, outcome: x.outcome, page, bridge, printer, ...(turn ? { turn } : {}), ...(from ? { from } : {}), ...(said ? { said } : {}), ...(devices.length ? { devices } : {}) }
}

/**
 * `updateTrial` on the report: whether the till says that its check of `runs`, the version it reports, is under way under
 * no turn (row 71: a shell from before the turn installed it). Of a turn, of another version, null or a shape this hub
 * cannot read: no. ⚠ Its `since` is the till's clock, and is never counted by.
 */
export function saysChecking(raw: unknown, runs: string | undefined): boolean {
  const x = raw as { version?: unknown; turn?: unknown } | null | undefined
  return !!x && sameVersion(x.version, runs) && !x.turn
}

/** The stop's reason: the first check that failed. */
const failedCheck = (c: Said): string => {
  const which = (['page', 'bridge', 'printer'] as const).find(k => c[k].result === 'failed')
  return which ? `check_${which}` : 'check'
}

/** The check taken. `received`: it is stored (or was, or is of a turn that is over), so the shell may stop saying it. `notify`: the tills to tell. */
export async function takeUpdateCheck(orgId: string, till: Till, check: Said, now = Date.now()): Promise<{ received: boolean; notify: string[] }> {
  const done = { received: true, notify: [] }
  const { version, ...kept } = check
  for (let i = 0; i < TRIES; i++) {
    const r = await recordOf(orgId, version)
    const prior = r.checks?.find(c => same(c.desktopId, till._id))
    if (prior?.id === check.id) return done
    // Step 3: a turn to go back that ran out is nobody's, and holds up no check.
    const mine = r.turn && same(r.turn.desktopId, till._id) && !(r.turn.back && turnFree(r.turn, now)) ? r.turn : null
    // It goes back under a turn that was asked, or is about to: whatever its check says is kept once that is over.
    if (mine?.back && (check.turn !== mine.name || (mine.step === 'going_back' && check.outcome !== 'back'))) return { received: false, notify: [] }
    // Row 90: of an earlier turn of the till, of this version or another.
    if (mine && (mine.legacy ? !!check.turn && check.turn !== mine.name : check.turn !== mine.name)) return done
    if (!mine) {
      const other = await DesktopRollout.findOne({ orgId, _id: { $ne: r._id }, 'turn.desktopId': till._id }, { turn: 1 }).lean<IDesktopRollout>()
      if (other?.turn && !turnFree(other.turn, now)) return done
    }
    // A version proven ends its trial: nothing later comes of that turn.
    if (check.turn && prior?.outcome === 'proven' && prior.turn === check.turn) return done
    const hold = mine?.legacy ? mine : null
    const own = mine && !mine.legacy ? mine : null
    if (own && ['asked', 'confirmed', 'installing'].includes(own.step)) return { received: false, notify: [] }
    if (own && own.step !== 'started' && !checkGoesOn(own) && check.outcome !== 'back') return done
    const unmade = !!check.turn && !!r.backNotMade?.some(x => same(x.desktopId, till._id) && x.turn === check.turn)

    // Rule 13: gone on without under this same turn, it holds the rollout, and the next till with a device, no more.
    const goneOn = !!prior?.goneOn && prior.turn === check.turn && (check.outcome === 'held' || check.outcome === 'printer_owed')
    const entry: IRolloutCheck = {
      ...kept, desktopId: till._id as IRolloutCheck['desktopId'], at: new Date(now),
      ...(goneOn ? { goneOn: true } : {}), ...(unmade && check.outcome === 'back' ? { notMade: true } : {}),
    }
    const set: Record<string, unknown> = { checks: [...(r.checks ?? []).filter(c => !same(c.desktopId, till._id)), entry] }
    const push: Record<string, unknown> = {}
    const pull: Record<string, unknown> = {}
    const name = check.turn ?? mine?.name
    let tell = false
    if (check.outcome === 'proven') {
      // Its own turn passes by the word. A turn an admin ended is over (as for a word): only the check is kept.
      // Section 9: at `failed` by a press alone, the check that passed ends the turn by itself: nobody goes back from it.
      const goesOn = checkGoesOn(own)
      const byThis = hold || goesOn || (!own && (!check.turn || listed(r.passed, till._id) || prior?.outcome === 'printer_owed' || prior?.outcome === 'held' || (unmade && prior?.outcome !== 'back')))
      if (byThis) {
        if (hold || goesOn) set.turn = null
        if (!listed(r.passed, till._id)) push.passed = { desktopId: till._id, ...(name ? { turn: name } : {}), at: new Date(now) }
        Object.assign(set, check.printer.result === 'passed'
          ? { printerAnswered: true, printerProof: { by: 'shell', desktopId: till._id, ...(name ? { turn: name } : {}), at: new Date(now) } }
          : passProof(r, till._id).set)
        pull.waiting = { desktopId: till._id }
        tell = true
      }
    } else {
      pull.passed = { desktopId: till._id }
      // ⚠ A till with a device took the version and proved no printer: the next one with a device waits (`deviceTillTookIt`).
      // A shell from before the turn said no `installing`, so nothing else says it.
      if ((till.fiscalDeviceIds ?? []).length && !goneOn) {
        const others = (r.deviceTook ?? []).filter(b => !(same(b.desktopId, till._id) && b.turn === name))
        Object.assign(set, { deviceTillTook: true, deviceTook: [...others, { desktopId: till._id, turn: name ?? check.id, at: new Date(now), ran: true }] })
      }
      if (check.outcome === 'back') {
        Object.assign(set, stopFor(r, failedCheck(check), now))
        if (!listed(r.failed, till._id)) push.failed = { desktopId: till._id, ...(name ? { turn: name } : {}), at: new Date(now), reason: failedCheck(check) }
        if (checkGoesOn(own)) set['turn.back.inCheck'] = false
        if (hold) {
          set.turn = { ...hold, legacy: false, step: 'failed', refusing: false, failedAt: new Date(now), lastWordAt: new Date(now), ...(check.from ? { backTo: check.from } : {}) }
        }
      } else {
        if (mine) set.turn = null
        tell = check.outcome === 'printer_owed'
      }
    }
    const more = { ...(Object.keys(push).length ? { $push: push } : {}), ...(Object.keys(pull).length ? { $pull: pull } : {}) }
    if (!(await writeIf(r, set, more))) continue
    if (check.outcome !== 'proven') await dropDeviceProof({ _id: r._id, orgId: r.orgId, 'printerProof.desktopId': till._id, 'passed.desktopId': { $ne: till._id } })
    logger[check.outcome === 'proven' ? 'info' : 'warn'](
      { orgId, desktopId: String(till._id), version, turn: check.turn, outcome: check.outcome, page: check.page, bridge: check.bridge, printer: check.printer },
      'The turn: a till said its check after an update',
    )
    return { received: true, notify: tell ? await waitersOf(r.orgId, till._id) : [] }
  }
  return { received: false, notify: [] }
}
