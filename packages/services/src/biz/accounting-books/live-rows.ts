/**
 * #1718: the rows of a store that its own programs write, or let run out, with nobody at a screen: the till holds its
 * printer, the desktop says it is there, a code runs out. `books-out` reads every row it must not touch before and after,
 * and one of these is no finding: it is counted and said, as a unit's wording is (`books-proof.ts#WORDING`).
 *
 * ⚠ A CLOSED list: any other row missing or written meanwhile is named by its model. A document of the shop never joins it.
 * - `comes_and_goes`: the row itself is the sign of life. Written every few seconds, and gone when what it says ends.
 * - `runs_out`: gone by the database's own clock (the model's expiry index), and no finding only once that time has come.
 *   Written meanwhile, or gone before its time, it is one.
 * - a list of fields: what beats of a row that stays. A row that differs in any other field is a finding.
 */
import { mongoose } from 'db/connection'

export const LIVE_ROWS: Readonly<Record<string, 'comes_and_goes' | 'runs_out' | readonly string[]>> = {
  // The hold of a till's device: every 5 s, gone when it is let go, or 5 minutes after the last beat.
  FiscalPresence: 'comes_and_goes',
  // A task in the background: its owner's heartbeat and its progress. Gone 7 days after it was made.
  BackgroundTask: 'comes_and_goes',
  // An LGR Desktop's heartbeat (`websocket/desktop.ts`).
  Desktop: ['lastSeenAt', 'lastPresence', 'updatedAt'],
  // How a device was last reached, and who holds it (`fiscal-presence.service.ts`, `device-reach.ts`, `time-sync.service.ts`).
  FiscalDevice: ['status', 'lastCommunicationAt', 'bridgeLostAt', 'serverHeldAt', 'clockHeld', 'updatedAt'],
  Code: 'runs_out',
  IdpCode: 'runs_out',
  OAuthHandoff: 'runs_out',
  DesktopEnrollmentCode: 'runs_out',
  NodeEnrollmentCode: 'runs_out',
  OnpremCredential: 'runs_out',
  RelayJob: 'runs_out',
  RelayReceipt: 'runs_out',
}

/** The part of a row that is not its beat, or null when all of the row is (or none of it: a model that is not listed). */
export function withoutBeat(model: string, row: any): any {
  const fields = LIVE_ROWS[model]
  return Array.isArray(fields) ? Object.fromEntries(Object.entries(row).filter(([k]) => !fields.includes(k))) : null
}

/** When the database lets a row of a `runs_out` model go, or null when it does not. */
export function runsOutAt(model: string, row: any): number | null {
  if (LIVE_ROWS[model] !== 'runs_out') return null
  for (const [key, options] of mongoose.models[model].schema.indexes()) {
    if (options?.expireAfterSeconds === undefined) continue
    const from = row[Object.keys(key)[0]]
    return from instanceof Date ? from.getTime() + Number(options.expireAfterSeconds) * 1000 : null
  }
  return null
}
