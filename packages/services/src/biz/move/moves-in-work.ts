/**
 * FR-20.127 (B52, #1283): the moves this server has in work, by its own record of each (`node_state`, `move:<id>`): what
 * the supervisor asks before it starts a second API and before it stops this one for it. `GET /work` cannot say it: it
 * names the job of the moves alike for a step of a move and for the look for one every ten seconds. And a move whose
 * step has ended still waits for its next one: an API stopped between two cuts nothing, but a copy that stops arriving
 * is a move that failed for good.
 */
import { NodeState } from 'db/models'

/** The phases a move goes on from by itself. ⚠ A phase added to the worker goes in one of the two lists (a test asks). */
export const PHASES_IN_WORK = ['importing', 'takingOver', 'removing', 'imported', 'frozen', 'draining', 'replacing'] as const

/** The ended ones, and those whose next step is another's: the answer of lgrai.app, or an export that goes on by chunks. */
export const PHASES_AT_REST = [
  'failed', 'refused', 'mismatch', 'reported', 'active', 'discarded', 'left', 'unfrozen', 'fenced', 'exported', 'uploaded', 'refused_by_global',
] as const

/** The phase of each move in work, none when there is none. ⚠ It throws when it cannot be read: that is never "none". */
export async function movesInWork(): Promise<string[]> {
  const rows: { value?: { phase?: string } }[] = await NodeState
    .find({ _id: /^move:/, 'value.phase': { $in: [...PHASES_IN_WORK] } }, { 'value.phase': 1 }).maxTimeMS(2_000).lean()
  return rows.map(r => String(r.value?.phase))
}
