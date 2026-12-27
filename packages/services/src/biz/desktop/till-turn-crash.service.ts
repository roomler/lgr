import { DesktopRollout, type IDesktopRollout, type IDesktopUpdateRecovery, type IRolloutCrash } from 'db/models'
import { logger } from '../../logger/logger.js'
import { compareVersions, parseVersion } from './version.js'
import { keepCrash, sameEvent, stopFor } from './till-turn-crashes.js'
import { tookAfter } from './till-turn-shut.js'
import { TRIES, dropDeviceProof, listed, recordOf, same, waitersOf, writeIf, type Till, type TurnOffer } from './till-turn.service.js'

/**
 * #1488: a till's report that the OFFERED version crash-loops stops that version's rollout, whatever the till could do
 * about it (`docs/architecture/the-turn-protocol.md`, section 4, "A crash loop is a verdict").
 *
 * The shell says a crash loop in its update-recovery report (`updateRecovery` on `PUT /api/desktop/v1/self`, lgr#999):
 * `rolled_back` when its kept installer put the version before back, `crash_loop` when nothing on the machine could. The
 * second comes from a start guard whose app never got as far as a word of the turn, so it was only ever a chip on the
 * Desktops page: the rollout stayed open, and once the turn was free the next till took the version. Every shell since
 * 0.1.16 sends it, those from before the turn too (their way back says no `verdict: back` either).
 *
 * - **Only the version offered now.** A crash loop of another version stops nothing. A server that cannot say what it
 *   offers (`offer` null) stops the version's own record when one is there (it was offered here), and makes none.
 * - **One crash loop stops a rollout once** (`crashes`, `till-turn-crashes.ts`): a report is known by its till and the
 *   moment the till gave it, so one said again does nothing to a rollout an admin has released since. It is the same event
 *   as that till's `verdict: back`, whichever comes first, only inside ONE release (mend 1): said after a release, of an
 *   event whose `back` came before it, it cannot be told from news, and stops.
 * - **A report with no usable moment** (`occurredOf`, mend 1) counts once per release: it stops again after the next.
 * - **A stop that stands is not touched**: who stopped it, when and why stay as they were.
 * - **The turn stays the till's**: the report does not say that no installer of the turn runs (section 6), so the turn
 *   and the refusal of its printing end by its word, or an admin's. Only a legacy hold, which refuses nothing, ends
 *   here; and ends as failed, where a report of the version alone would have passed it (`noteReportedVersion`).
 */

/** The stop's reason: the till went back by itself, or could not. */
export const CRASH_LOOP = 'crash_loop'
export const CRASH_LOOP_STUCK = 'crash_loop_no_way_back'

/** A till's clock may be a zone or a day off. Beyond that its `at` names no moment, and may be the same at every crash. */
const AT_OFF_MS = 24 * 60 * 60_000

const ms = (d: Date | string | null | undefined): number => (d == null ? 0 : new Date(d).getTime())

/**
 * The moment the till gave its report, or null where it is no moment: absent, not a number or <= 0 (left out by
 * `normalizeUpdateRecovery`), more than a day ahead of the hub's clock, or more than a day before the rollout's record
 * was made (#1494: a till with a dead clock battery starts at the same old date each time, so two crash loops could
 * carry one second).
 */
function occurredOf(report: IDesktopUpdateRecovery, r: Pick<IDesktopRollout, 'createdAt'>, now: number): Date | null {
  const at = ms(report.occurredAt)
  return at > 0 && at >= ms(r.createdAt) - AT_OFF_MS && at <= now + AT_OFF_MS ? new Date(at) : null
}

export function sameVersion(a: unknown, b: unknown): boolean {
  const x = parseVersion(a)
  const y = parseVersion(b)
  return !!x && !!y && compareVersions(x, y) === 0
}

/** Whether a report says that its version crash-looped (`no_rollback_kept` says only that no way back was kept). */
export function saysCrashLoop(report: Pick<IDesktopUpdateRecovery, 'kind'> | null | undefined): boolean {
  return report?.kind === 'crash_loop' || report?.kind === 'rolled_back'
}

/**
 * The report taken for the rollout. `taken` false: the record changed under every try, and the report must not be
 * acknowledged, so the till says it again. `notify`: the tills to tell that the turn is free.
 */
export async function takeCrashReport(
  orgId: string, till: Till, report: IDesktopUpdateRecovery | null, offer: TurnOffer | null, now = Date.now(),
): Promise<{ taken: boolean; notify: string[] }> {
  if (!report || !saysCrashLoop(report)) return { taken: true, notify: [] }
  if (offer && !sameVersion(offer.version, report.version)) return { taken: true, notify: [] }
  const version = offer?.version ?? report.version
  for (let i = 0; i < TRIES; i++) {
    const r = offer ? await recordOf(orgId, version) : await DesktopRollout.findOne({ orgId, version }).lean<IDesktopRollout>()
    if (!r) return { taken: true, notify: [] }
    const crashes = r.crashes ?? []
    const at = occurredOf(report, r, now)
    if (at && crashes.some(c => same(c.desktopId, till._id) && c.at && ms(c.at) === at.getTime())) return { taken: true, notify: [] }
    const mine = r.turn && same(r.turn.desktopId, till._id) ? r.turn : null
    // Heard already in this release with no moment (its `verdict: back`, or a report without one): this one only dates it.
    const said = crashes.findIndex(c => !c.at && sameEvent(r, c, till._id, mine?.name))
    const reason = report.kind === 'rolled_back' ? CRASH_LOOP : CRASH_LOOP_STUCK
    const crash: IRolloutCrash = { desktopId: till._id as IRolloutCrash['desktopId'], ...(at ? { at } : {}), ...(mine ? { turn: mine.name } : {}) }
    const stops = r.state !== 'stopped'
    const set = {
      crashes: said < 0 ? keepCrash(crashes, crash) : crashes.map((c, n) => (n === said && at ? { ...c, at } : c)),
      ...stopFor(r, reason, now),
      ...(mine?.legacy ? { turn: null, ...tookAfter(r, mine.name, true) } : {}),
    }
    const failed = { desktopId: till._id, at: new Date(now), reason, ...(mine ? { turn: mine.name } : {}) }
    // A till that passed at its first report and then crash-looped did not pass.
    const more = { $pull: { passed: { desktopId: till._id } }, ...(listed(r.failed, till._id) ? {} : { $push: { failed } }) }
    if (!(await writeIf(r, set, more))) continue
    // As at `verdict: back`: a device's answer on a till that did not pass proves no printer (#1476 mend 1).
    await dropDeviceProof({ _id: r._id, orgId: r.orgId, 'printerProof.desktopId': till._id, 'passed.desktopId': { $ne: till._id } })
    logger.warn({ orgId, desktopId: String(till._id), version, kind: report.kind, reason: report.reason, stops }, 'The turn: the version crash-loops on a till; its rollout is stopped')
    return { taken: true, notify: mine?.legacy ? await waitersOf(r.orgId, till._id) : [] }
  }
  return { taken: false, notify: [] }
}
