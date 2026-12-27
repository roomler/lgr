/**
 * FR-20.129 (#1293): what is scanned while the sale page loads the build served goes nowhere. The page that goes takes nothing more
 * into its cart, and the page that comes has no search field yet. A scanner beeps all the same, so the cashier is told.
 *
 * Two pages notice it, and `sessionStorage` carries it from one to the other:
 *  - the page that goes, from `begin` on: any key a scanner sends, and any article refused (`note`);
 *  - the page that comes, from its first line: the script in `web/index.html`, which runs only when `GOING_KEY` says that this tab
 *    loads by itself. It passes over a key typed into a field: that is a sign-in, no scan.
 * `end` is asked once the search has the cursor, or once the load was called off, and says what was noticed.
 *
 * ⚠ `web/index.html` holds the keys, the minute and the test of a key once more, since it runs before the app:
 * `unit/missed-scans.test.ts` holds the two together.
 */
export const GOING_KEY = 'lgr_build_going'
export const MISSED_KEY = 'lgr_scans_missed'
/** What was written longer ago than this is of another load. */
export const COUNTS_MS = 60_000

type Key = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>
/** A character or Enter: what a scanner types, and no shortcut. */
export const isScanKey = (e: Key): boolean => !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'Enter' || String(e.key).length === 1)

export interface ScanPage {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  wall(): number
  listen(on: (e: Key) => void): void
  unlisten(on: (e: Key) => void): void
}

export function createMissedScans(page: ScanPage) {
  const write = (key: string) => { try { page.storage.setItem(key, String(page.wall())) } catch { /* no storage: nothing is carried over */ } }
  const take = (key: string): boolean => {
    try {
      const at = Number(page.storage.getItem(key) || 0)
      page.storage.removeItem(key)
      return Math.abs(page.wall() - at) < COUNTS_MS
    } catch {
      return false
    }
  }
  const note = () => write(MISSED_KEY)
  const onKey = (e: Key) => { if (isScanKey(e)) note() }
  return {
    /** The page goes. `unread`: it still says what an earlier load missed, and the next page goes on saying it. */
    begin(unread: boolean): void {
      write(GOING_KEY)
      if (unread) note()
      page.listen(onKey)
    },
    note,
    /** `loaded`: this tab loaded by itself just now. `missed`: something was scanned meanwhile. */
    end(): { loaded: boolean; missed: boolean } {
      page.unlisten(onKey)
      return { loaded: take(GOING_KEY), missed: take(MISSED_KEY) }
    },
  }
}
