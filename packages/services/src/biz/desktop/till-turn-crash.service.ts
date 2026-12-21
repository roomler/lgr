import { DesktopRollout, type IDesktopRollout, type IDesktopUpdateRecovery, type IRolloutCrash } from 'db/models'
import { logger } from '../../logger/logger.js'
import { compareVersions, parseVersion } from './version.js'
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
 * - **One crash loop stops a rollout once** (`crashes`): a report is known by its till and the moment the till gave it,
 *   and is the same event as that till's `verdict: back`, whichever comes first. So a report said again, or late, does
 *   nothing to a rollout an admin has released since.
 * - **A stop that stands is not touched**: who stopped it, when and why stay as they were.
 * - **The turn stays the till's**: the report does not say that no installer of the turn runs (section 6), so the turn
 *   and the refusal of its printing end by its word, or an admin's. Only a legacy hold, which refuses nothing, ends
 *   here; and ends as failed, where a report of the version alone would have passed it (`noteReportedVersion`).
 */

/** The stop's reason: the till went back by itself, or could not. */
export const CRASH_LOOP = 'crash_loop'
export const CRASH_LOOP_STUCK = 'crash_loop_no_way_back'

/** The steps under which the turn's version may have run on the till. */
const RAN: ReadonlySet<string> = new Set(['installing', 'started', 'failed', 'going_back'])

const ms = (d: Date | string | null | undefined): number => (d == null ? 0 : new Date(d).getTime())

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
    const at = new Date(ms(report.occurredAt))
    if (crashes.some(c => same(c.desktopId, till._id) && c.at && ms(c.at) === at.getTime())) return { taken: true, notify: [] }
    const mine = r.turn && same(r.turn.desktopId, till._id) ? r.turn : null
    const ran = mine && !mine.legacy && RAN.has(mine.step) ? mine : null
    // Its `verdict: back` said it already: the same crash loop, which this report only dates.
    const said = report.kind === 'rolled_back'
      ? crashes.findIndex(c => same(c.desktopId, till._id) && !c.at && (!ran || c.turn === ran.name))
      : -1
    if (said >= 0) {
      if (await writeIf(r, { crashes: crashes.map((c, n) => (n === said ? { ...c, at } : c)) })) return { taken: true, notify: [] }
      continue
    }
    const reason = report.kind === 'rolled_back' ? CRASH_LOOP : CRASH_LOOP_STUCK
    const crash: IRolloutCrash = { desktopId: till._id as IRolloutCrash['desktopId'], at, ...(ran ? { turn: ran.name } : {}) }
    const stops = r.state !== 'stopped'
    const set = {
      crashes: [...crashes, crash],
      ...(stops ? { state: 'stopped', stoppedAt: new Date(now), stoppedBy: 'failure', stopReason: reason } : {}),
      ...(mine?.legacy ? { turn: null } : {}),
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
