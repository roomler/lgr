/**
 * FR-20 B47 (FR-20.126, the design's row 30): the tills a master's update waits for. A release names
 * in its signed `HOME.json` the oldest desktop app it needs; the supervisor's gate holds the update
 * while a till registered to this server and not revoked runs below it, and `lgr-server update apply`
 * refuses it, naming the till (`packages/server/src/updates.rs#tills_below`). The API answers which
 * desktop app each such till last said it runs, in its control socket's status (`desktopApps`), beside
 * the till sessions it counts for the same gate.
 *
 * - A till is a desktop of an org homed here (`hubScope`: one freezing for a move too) that is not revoked: a revoked one counts no
 *   more, and one somebody else installed counts the same.
 * - Its version is what it last reported (`appVersion`), or `null` when it never said: the gate counts
 *   such a till as below the line, since nothing says it runs what the release needs.
 * - The oldest first, at most {@link DESKTOP_APPS_MAX}: the gate names a few, and the status is read
 *   every few minutes.
 */
import { Desktop } from 'db/models'
import { hubScope } from 'db/home/home'

/** The most tills the status names. */
export const DESKTOP_APPS_MAX = 50

export interface DesktopApp {
  name: string
  /** The desktop app it last said it runs, or null when it never said. */
  version: string | null
}

/** `1.2.3` as three numbers; anything else sorts first, as the oldest. */
function parts(v: string | null): number[] {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v ?? '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [-1, -1, -1]
}

function older(a: DesktopApp, b: DesktopApp): number {
  const [x, y] = [parts(a.version), parts(b.version)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return a.name.localeCompare(b.name)
}

/** The tills registered to this server and not revoked, with the desktop app each runs, the oldest first. */
export async function desktopAppsHere(): Promise<DesktopApp[]> {
  const rows = await Desktop.find({ status: { $ne: 'revoked' }, ...(await hubScope()) }, { name: 1, appVersion: 1 }).lean().exec()
  return rows
    .map((d: { name?: string; appVersion?: string }) => ({ name: String(d.name ?? ''), version: d.appVersion?.trim() || null }))
    .sort(older)
    .slice(0, DESKTOP_APPS_MAX)
}
