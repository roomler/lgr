import { DesktopRollout, POSSession } from 'db/models'
import { hubScope } from 'db/home/home'
import { installBegan, turnFree } from './till-turn.service'
import { yesInstalls } from './till-yes-end'

const ms = (d: Date | string | number | null | undefined): number => (d == null ? 0 : new Date(d).getTime())

/**
 * The till sessions open on this server's tills, a control Z in doubt among them: what the gate of the server's own update
 * defers on (FR-20.20), said as `posOpen` in the control socket's status. An org `freezing` for a move counts (`hubScope`).
 */
export async function openTillSessions(): Promise<number> {
  return POSSession.countDocuments({ status: { $in: ['open', 'closing_control'] }, ...(await hubScope()) }).exec()
}

/**
 * The API's answer to the gate of the server's own update (row 84): whether a till holds the turn, and once its
 * install has begun, since when. Every yes the records keep counts, a yes with no turn among them. Of several, the
 * gate waits for the latest install, and for any that has not begun.
 *
 * A shell from before the turn (mend 2, F3) has begun nothing while its turn is at `asked`: it was only served the
 * manifest, and may install at any moment of its hold, so the gate stays shut for that hold (20 minutes at most from
 * its last manifest request). Once its till reports the version, its install is timed from that report.
 * A till gone on without (`silentRefused`) holds no gate: it was silent past the gate's 15 minutes already.
 * A way back counts as an install (mend 3, F4): at `failed` timed from the verdict that failed, at `going_back` from
 * the way back's yes (#1434 mend 2).
 * An org `freezing` here for a move counts (`hubScope`): its till installs whatever the org's record says of writes.
 */
export async function tillTurnForGate(now = Date.now()): Promise<{ held: boolean; installSince: string | null; installSecsAgo: number | null }> {
  const rows = await DesktopRollout.find(
    { ...(await hubScope()), $or: [{ turn: { $ne: null } }, { 'yeses.until': { $gt: new Date(now) } }] },
    { turn: 1, yeses: 1 },
  ).lean()
  let held = false
  let notBegun = false
  let latest = 0
  for (const r of rows) {
    const t = r.turn
    if (t && !turnFree(t, now)) {
      held = true
      const since = t.legacy ? (t.step === 'started' ? ms(t.startedAt) : 0) : t.step === 'going_back' || t.step === 'failed' ? installBegan(t) : ms(t.installingAt)
      if (!since) notBegun = true
      else latest = Math.max(latest, since)
    }
    for (const y of r.yeses ?? []) {
      if (ms(y.until) <= now) continue
      held = true
      // FR-20 B59: before its `installing` none has begun: the yes ends by itself within 2 minutes, or its install does begin.
      if (yesInstalls(y)) latest = Math.max(latest, ms(y.at))
      else notBegun = true
    }
  }
  if (!held || notBegun) return { held, installSince: null, installSecsAgo: null }
  return { held, installSince: new Date(latest).toISOString(), installSecsAgo: Math.max(0, Math.floor((now - latest) / 1000)) }
}
