import { DesktopRollout, type IDesktopRollout } from 'db/models'
import { sameVersion } from './till-turn-crash.service.js'
import { takeTurnWord, writeIf, type Till } from './till-turn.service.js'
import { parseVersion } from './version.js'

/**
 * FR-20.128 (B57), rule 12 (`docs/architecture/the-turn-protocol.md`, section 8): **the way back ends by the report of a
 * shell that says no word of its turn.** The version before may be a shell from before the turn, or one that lost the
 * turn's name: without this its devices stay refused, its manifest withheld and every other till at `turn_held` until an
 * admin ends the turn and releases the devices.
 *
 * ⚠ Only at `going_back` with its yes sealed. At `installing` the version before still runs and reports until its
 * installer closes it; at `started` and `failed` nothing is refused, and the shell's own word says what became of it.
 * ⚠ Only by a report made after that yes: by its number against the yes's, or, of a shell that numbers none, by the
 * till's clock against the report kept before it. `takeReport` takes a late copy once the till was away for 30 s.
 * ⚠ A shell that numbers its reports is one of the turn. It says nothing while the way back's installer may still run
 * (section 6), and keeps its printer shut meanwhile. Its silence counts only after `WENT_BACK_QUIET_MS`.
 */
export const WENT_BACK_QUIET_MS = 2 * 60_000

const ms = (d: Date | string | null | undefined): number => (d == null ? NaN : new Date(d).getTime())

export interface WentBackReport {
  runs: string
  seq?: number
  clientTime?: string
  /** The till's last report the hub kept before this one. */
  before?: { seq?: number; clientTime?: Date | string } | null
}

/** A report that says no word of a turn, taken as the way back's `started` where it proves it. Returns the tills to tell. */
export async function noteWentBack(orgId: string, till: Till, said: WentBackReport, now = Date.now()): Promise<string[]> {
  if (!parseVersion(said.runs)) return []
  const r = await DesktopRollout.findOne({ orgId, 'turn.desktopId': till._id, 'turn.step': 'going_back' }).lean<IDesktopRollout>()
  const t = r?.turn
  if (!r || !t || t.legacy || t.sealed === false || sameVersion(said.runs, r.version)) return []
  if (said.seq !== undefined) {
    if (said.seq <= (t.seq ?? said.before?.seq ?? -1)) return []
    if (!(ms(t.backSeenAt) >= ms(t.wayBackAt))) {
      // Its first report since that yes. Lost to another write: its next report is the first.
      await writeIf(r, { 'turn.backSeenAt': new Date(now) }, {}, { 'turn.name': t.name })
      return []
    }
    if (now - ms(t.backSeenAt) < WENT_BACK_QUIET_MS) return []
  } else if (ms(said.clientTime) < ms(said.before?.clientTime)) return []
  return (await takeTurnWord(orgId, till, { step: 'started', turn: t.name, version: said.runs }, now)).notify ?? []
}
