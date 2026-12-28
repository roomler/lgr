import { Desktop, type ITillWord } from 'db/models'
import { HomeElsewhereError, homeOf, isHomeHere } from 'db/home/home'
import { nodeRole } from 'config'
import { devicesOfTill } from './till-bridges.service'

/**
 * #1286, "The server knows which till sells" (`docs/architecture/updates-without-a-gap.md`): the hub's one answer
 * to "does this till sell", which the turn of the tills' updates reads, and what it is made of.
 *
 * - **The page's word.** Every page of the web app in a till's window says it is idle at its load, whatever it
 *   shows (the PIN pad, the journal, a `startPath`), signed in or not, and again every 60 s; the sale page and the
 *   storno's dialog say when a `sale` or a `storno` is in hand, again every 30 s while it is, and when it is done.
 *   Each word names the page's build and its load, and counts on within that load. The hub keeps it for 90 s on the
 *   till's row, in the database, where every process reads it: on the row of the till whose credential it carried
 *   (the loopback proxy adds it behind a shop's server), or, with none, of the till that carries the device it
 *   names. The latest of each load is kept, and an older one, delayed on its way, is acknowledged and not acted on
 *   (row 93). A word in hand keeps every device its load's words in hand named, until its "done": the till's route
 *   names none, and must never undo what the person's route named. An idle word needs no signed-in person, only the till's credential (`POST /api/till-word`).
 * - **The till's window.** Whether it is open, and since when, as the shell says it in its report and heartbeat. A
 *   shell that says nothing has its window open from its connection to the presence socket, for as long as it stays
 *   connected, across a reconnect within 90 s (`connectionSince`). A till its presence reads as gone (not seen for
 *   90 s, `PRESENCE_STALE_MS`) has no window open, whatever its shell said last: the hub cannot reach it and it sells
 *   nothing through it. A word placed by the till's clock is kept by that moment, but one that arrives more than 30 s
 *   after the one kept is taken whatever it says: no report is on its way that long, so that clock was set back
 *   (row 93). A report counted by the shell (`seq`) is kept by its count, with an escape for a count set back: one
 *   placed more than 30 s after the one kept, or on a connection newer than the one kept when it is placed no earlier
 *   than it or the one kept was taken more than 30 s before.
 * - **The answer** (`tillSells`): a receipt open on a device the till carries, asked of the process that holds it;
 *   a sale or a storno in hand in a page whose word names this till or a device it carries; and, while its window
 *   is open, a page that has said nothing since that window opened, the 90 s after the hub's first answer since its
 *   start and after its shell's reconnect until its page's first word since (row 40), and a till registered to the
 *   cloud, whose page's word can name no till: by the coordinator's ruling (row 40 of the design), such a till counts
 *   as selling whenever its window is open (`cloud_window_open`), and is never listed as waiting for a reload.
 * - **The marks of another version** (rows 5 and 76): what this version keeps of a till's page and window (`page`,
 *   `connectedSince`, `window`) is trusted only while every write of the row's `lastSeenAt` since was by a version
 *   that keeps them. Each of this version's writes it with `heardAt`, the same moment (`seenNow`); a version from
 *   before writes `lastSeenAt` alone. A row whose two differ had such a version in between: its till's page may have
 *   gone back to a build that says nothing, so its page counts as unheard, its run of connections does not go on, and
 *   the next write of this version clears those marks (`marksOfAnotherVersion`): the page must speak again.
 * - **An org that writes nothing here** (freezing or frozen for a move, fenced, on hold, or homed on another node: the
 *   home guard's own test, `isHomeHere`): its tills' heartbeats cannot write, so their windows would read as closed
 *   after 90 s, and a page's word is refused (409, never "heard"). Its tills read as holding (`home_frozen`) for as
 *   long as it is so, and for 90 s after it writes here again (`home_thawed`, from its home record's `since`), until
 *   their page's first word since: their windows read as closed until their shells' next beats. Meanwhile, until
 *   its shell's first beat since, the reload list reads its window as it stood at its last beat written.
 * - **The hub's start** (rows 5, 40 and 76): a page counts as heard only by a word since the hub's first answer since
 *   its start, as well as since its window opened. A version from before may have served the till's page in between
 *   (a way back and forward again) while its shell's presence never reached it, so that nothing on the row says so;
 *   every page of this version speaks within 60 s, so only a page that does not speak holds for it. A forward step of
 *   the server's clock is a start as well (`noteHubAnswering`).
 * - **A till that carries a device, after the hub's start or a thaw** (this tightens row 40 for such a till): it holds
 *   the full 90 s, and its own page's first word since does not end it early. Another page may have a sale or a storno
 *   in hand on its device (a till that rings up on it, a back-office browser), whose word, kept on that page's own
 *   row, ran out while the hub was away or the org frozen, and is said again only at that page's next beat, up to
 *   ~10 s later. The till's own idle page knows nothing of it, so its word cannot free the device. A till with no
 *   device keeps row 40's rule: no other page's word can hold it.
 * - **A key rotated** (`keyRotatedAt`): the shell's proxy keeps its token up to 10 minutes and forgets it only on a
 *   `desktop_*` refusal, so every request of its window, the page's words among them, is refused `key_rotated` until
 *   then. A till whose page has not spoken since the rotation, its window open, holds (`key_rotated`) until it does.
 * - **The words kept** on a till's row: the latest of each load, the expired dropped first, then the idle ones; a live
 *   word in hand is never dropped. Beyond `MAX_IN_HAND` of them the oldest are folded into one word per state that
 *   holds every device they named until the last of them expires: a bound that can only hold the till.
 *   Since every page of this version speaks at its load, one that has not is a page from before this version, or
 *   one that has not reached this server since its window opened (frozen, or its link away).
 * - **The reload list** (`waitingForReload: 'unheard'`) names a till whose page has not spoken only once one idle
 *   period of the page's word (`UNHEARD_LISTED_AFTER_MS`) has passed since its window opened and since the hub's start:
 *   a page's word that landed just before its shell's reconnect, or before the hub's start, is said again within it,
 *   and since its org's thaw when the hub started after its page's last word and before the thaw (its words were
 *   refused in between). The till holds all along (`page_unheard`). Within that period a page whose build the row
 *   knows, and which is not the one served, is listed `other_build` at once: only a page of no known build waits.
 *
 * ⚠ Everything here is node state on the till's row (`lastPresence`, replicated `node`): what a till's page and
 * shell say is the knowledge of the node they talk to, as its presence is.
 */

/** How long a page's word holds. A page with a sale in hand says it again every 30 s. */
export const WORD_LIFE_MS = 90_000
/** A word placed by the till's clock that names an older moment is still taken this long after the one kept. */
export const CLOCK_SET_BACK_MS = 30_000
/** A page loaded up to this long before its window's `since` by the same clock is still that window's page. */
const SAME_CLOCK_SLACK_MS = 2_000
/**
 * A page that has not spoken is listed as waiting for a reload only this long after its window opened and after the
 * hub's start: an idle page says its word again every 60 s, on a 5 s beat, and its answer may take 10 s.
 */
export const UNHEARD_LISTED_AFTER_MS = 75_000
/** The words a till's row keeps, the live words in hand among them, when the idle ones fill it. */
export const MAX_WORDS = 8
/** Live words in hand kept one by one; beyond them the oldest are folded (`boundWords`), never dropped. */
export const MAX_IN_HAND = 32
/** The load of a folded word: no page names it (a page's load is a UUID, by the routes' schema). */
export const FOLDED_LOAD = '~folded'
/** A compare-and-set that lost to another process reads again, this many times at most. */
const TRIES = 4
/**
 * A socket the row names counts while its till was seen this recently: `presenceOf`'s rule (`PRESENCE_STALE_MS`,
 * `desktop.service.ts`), as a number, since that file imports this one.
 */
const CONNECTED_SEEN_MS = 90_000

export type PageState = 'idle' | 'sale' | 'storno'

export type TillSellsReason =
  /** A receipt is open on a device the till carries, by the count of the process that holds it. */
  | 'receipt_open'
  /** The process that holds one of its devices did not answer: counted as open. */
  | 'receipt_unknown'
  | 'sale_in_hand'
  | 'storno_in_hand'
  /** Its window is open and its page has said no word since it opened: a page from before this version, or one cut off. */
  | 'page_unheard'
  /**
   * Within 90 s of the hub's first answer since its start, or of a forward step of its clock, and its page has not
   * spoken since; a till that carries a device, the full 90 s.
   */
  | 'hub_started'
  /** Within 90 s of its shell's reconnect, and its page has not spoken since. */
  | 'shell_reconnected'
  /** Registered to the cloud, whose page's word names no till: selling whenever its window is open. */
  | 'cloud_window_open'
  /**
   * Its org writes nothing here now (freezing or frozen for a move, fenced, on hold, or homed on another node): its
   * presence cannot be kept.
   */
  | 'home_frozen'
  /**
   * Within 90 s of its org becoming writable here again, and its page has not spoken since (`home_frozen` before); a
   * till that carries a device, the full 90 s.
   */
  | 'home_thawed'
  /** Its key was rotated since its page last spoke, its window open: its page cannot be heard until its proxy renews. */
  | 'key_rotated'

/**
 * Every reason, at run time: what the Desktops page needs a sentence for in every language
 * (`unit/till-sells-reasons.test.ts`). `satisfies` keeps it the type's own list, no more and no less.
 */
export const TILL_SELLS_REASONS = Object.keys({
  receipt_open: true, receipt_unknown: true, sale_in_hand: true, storno_in_hand: true, page_unheard: true, hub_started: true,
  shell_reconnected: true, cloud_window_open: true, home_frozen: true, home_thawed: true, key_rotated: true,
} satisfies Record<TillSellsReason, true>) as TillSellsReason[]

/** The answer. `sells` is true when any reason holds. */
export interface TillSells {
  desktopId: string
  sells: boolean
  why: TillSellsReason[]
  window: { open: boolean; since: string | null; from: 'shell' | 'connection' }
  page: { build: string | null; spokeAt: string | null }
  /**
   * The Desktops page lists such a till as waiting for a reload of its page, while its window is open. Never a till
   * registered to the cloud: its page's word names no till, so the hub cannot know its page (`cloud_window_open`).
   */
  waitingForReload: null | 'unheard' | 'other_build'
}

/** What a device's holder says of an open receipt: true, false, or null when it could not be asked. */
export type ReceiptOpen = (orgId: string, deviceId: string) => Promise<boolean | null>

// ── The hub's first answer since its start ─────────────────────────────────────────────────────

let hubAnsweringSince: number | null = null
/** When the server's clock last stepped forward between two answers (`noteHubAnswering`), or null. */
let clockSteppedAt: number | null = null
/** The wall clock and the monotonic one at the last answer: a step is the wall's advance beyond the monotonic's. */
let lastWall: number | null = null
let lastMono: number | null = null
let monotonic: () => number = () => performance.now()

/**
 * A forward step of the server's clock beyond this, between two answers, counts as the hub's start. A word lives 90 s
 * and is said again every 30 s, a beat every 30 s: a step of more than about 30 s may run a live one out. 10 s is
 * far above what a clock slewed by NTP drifts between answers, and far below that.
 */
export const CLOCK_STEP_MS = 10_000

/**
 * The hub's first answer since its start (row 40): not the process's start, since the API runs its migrations
 * before it listens. Called on every request (cheap), and by `tillSells` itself.
 *
 * ⚠ A forward step of the server's clock (NTP right after boot, a host resumed) ages every word, window and beat at
 * once by the step: a step of more than 90 s expires them all, a till with a cart among them. Such a step, the wall
 * clock advancing more than the monotonic one (`performance.now()`) between two answers, is taken as the hub's start
 * (`clockSteppedAt`): every till holds for 90 s as after one, whether its window reads open or not (its beats look
 * old until the next). A step back only makes words live longer: it holds, and needs nothing.
 */
export function noteHubAnswering(now = Date.now(), mono = monotonic()): void {
  if (hubAnsweringSince === null) hubAnsweringSince = now
  else if (lastWall !== null && lastMono !== null && (now - lastWall) - (mono - lastMono) > CLOCK_STEP_MS) {
    hubAnsweringSince = now
    clockSteppedAt = now
  }
  lastWall = now
  lastMono = mono
}

/** The hub's first answer since its start, or null before any (tests, and logs). */
export function hubAnswering(): number | null {
  return hubAnsweringSince
}

/** When the server's clock last stepped forward between two answers, or null (tests, and logs). */
export function clockStepped(): number | null {
  return clockSteppedAt
}

/** Tests only: the hub as just started (`at`), or as never having answered (null); no step of its clock seen. */
export function setHubAnsweringSince(at: number | null): void {
  hubAnsweringSince = at
  clockSteppedAt = null
  lastWall = null
  lastMono = null
}

/**
 * Tests only: the monotonic clock a step of the wall clock is measured against (null: `performance.now()`). A test
 * that moves the wall clock by hand (`setSystemTime`) gives the same clock here, or every move reads as a step.
 */
export function setMonotonicClock(clock: (() => number) | null): void {
  monotonic = clock ?? (() => performance.now())
  lastWall = null
  lastMono = null
}

// ── Row 93: the latest word of each kind ───────────────────────────────────────────────────────

const ms = (d: Date | string | number | null | undefined): number | undefined => {
  if (d === null || d === undefined) return undefined
  const t = d instanceof Date ? d.getTime() : typeof d === 'number' ? d : Date.parse(d)
  return Number.isFinite(t) ? t : undefined
}

/**
 * Whether a word placed by the till's clock at `placed` is taken over the one kept (placed at `kept.placed`, taken
 * by the hub at `kept.takenAt`): a later moment, or any moment once 30 s have passed since the kept one was taken.
 */
export function clockWordIsNewer(kept: { placed?: number; takenAt?: number } | null | undefined, placed: number, now: number): boolean {
  if (!kept || kept.placed === undefined) return true
  if (placed > kept.placed) return true
  return now - (kept.takenAt ?? 0) > CLOCK_SET_BACK_MS
}

/**
 * Whether a report is the latest: by the number the shell counts its reports with when both carry one, else by
 * `clientTime` under the 30 s rule. A report with neither is taken, as every report was before.
 *
 * ⚠ No counter without an escape: a count set back (the shell's file lost, a reinstall) would refuse every report
 * after it for good. A report counted lower than the one kept is still taken when it is placed more than 30 s after
 * it by the till's clock, or when it comes on a connection newer than the one kept (`connectedAt`, the shell's last
 * connection to the presence socket, later than the moment the kept one was taken: the shell has restarted or
 * reconnected since) AND either is placed no earlier than the kept one by the till's clock, or the kept one was taken
 * more than 30 s ago. ⚠ Not by the connection alone: a report of the old connection still on its way when the shell
 * reconnected would be taken, and name a version older than the one kept; none is on its way 30 s, so a shell whose
 * counter and clock were both set back is taken on its new connection once the kept report is that old.
 */
export function reportIsNewer(
  kept: { seq?: number; clientTime?: Date | string; takenAt?: Date | string } | null | undefined,
  input: { seq?: number; clientTime?: string },
  now: number,
  connectedAt?: Date | string | null,
): boolean {
  if (!kept) return true
  const placed = ms(input.clientTime)
  if (typeof input.seq === 'number' && typeof kept.seq === 'number') {
    if (input.seq > kept.seq) return true
    const keptPlaced = ms(kept.clientTime)
    if (placed !== undefined && keptPlaced !== undefined && placed - keptPlaced > CLOCK_SET_BACK_MS) return true
    const connected = ms(connectedAt)
    const keptTaken = ms(kept.takenAt)
    const newConnection = connected !== undefined && keptTaken !== undefined && keptTaken < connected
    if (!newConnection) return false
    if (now - keptTaken! > CLOCK_SET_BACK_MS) return true
    return placed !== undefined && keptPlaced !== undefined && placed >= keptPlaced
  }
  if (placed === undefined) return true
  return clockWordIsNewer({ placed: ms(kept.clientTime), takenAt: ms(kept.takenAt) }, placed, now)
}

/** What became of a report: the latest, kept; an older one, acknowledged and not acted on; or not kept (503). */
export type ReportTaken = 'taken' | 'older' | 'lost'

/**
 * A report's ordering, and what only the latest report may write (`latest`: its version, what waits on it, ...),
 * written in one step with the mark of the report kept. 'older': acknowledged and not acted on. 'lost': the row's
 * compare-and-set lost to other processes every time, so nothing was written; the route answers 503 with
 * `Retry-After`, as the page's word does, never as an older report.
 */
export async function takeReport(
  desktop: { _id: unknown; orgId: unknown; lastPresence?: any },
  input: { seq?: number; clientTime?: string },
  latest: { set: Record<string, unknown>; unset: Record<string, ''> },
  now = Date.now(),
): Promise<ReportTaken> {
  let kept = desktop.lastPresence?.report
  let connectedAt = desktop.lastPresence?.connectedAt
  for (let i = 0; i < TRIES; i++) {
    if (!reportIsNewer(kept, input, now, connectedAt)) return 'older'
    const mark = {
      ...(typeof input.seq === 'number' ? { seq: input.seq } : {}),
      ...(ms(input.clientTime) !== undefined ? { clientTime: new Date(ms(input.clientTime)!) } : {}),
      takenAt: new Date(now),
    }
    const res = await Desktop.updateOne(
      { _id: desktop._id, orgId: desktop.orgId, 'lastPresence.report.takenAt': kept?.takenAt ?? null },
      { $set: { ...latest.set, 'lastPresence.report': mark }, ...(Object.keys(latest.unset).length ? { $unset: latest.unset } : {}) },
    )
    if (res.matchedCount) return 'taken'
    const row: any = await Desktop.findOne({ _id: desktop._id, orgId: desktop.orgId }, { 'lastPresence.report': 1, 'lastPresence.connectedAt': 1 }).lean()
    if (!row) return 'older'
    kept = row.lastPresence?.report
    connectedAt = row.lastPresence?.connectedAt
  }
  return 'lost'
}

/**
 * The shell's word about its till's window, from its report or its heartbeat. False when it was not taken: an older
 * one, or one that cannot be read. ⚠ A row the home guard refuses (an org frozen for a move) takes nothing, as the
 * heartbeat's own write does (#1222).
 */
export async function takeWindowWord(
  orgId: string,
  desktopId: string,
  word: { open?: unknown; since?: unknown } | null | undefined,
  now = Date.now(),
): Promise<boolean> {
  if (!word || typeof word.open !== 'boolean') return false
  const since = ms(typeof word.since === 'string' ? word.since : undefined)
  if (since === undefined) return false
  try {
    for (let i = 0; i < TRIES; i++) {
      const row: any = await Desktop.findOne({ _id: desktopId, orgId }, { 'lastPresence.window': 1 }).lean()
      if (!row) return false
      const kept = row.lastPresence?.window
      if (!clockWordIsNewer(kept && { placed: ms(kept.since), takenAt: ms(kept.takenAt) }, since, now)) return false
      const same = kept && ms(kept.since) === since && kept.open === word.open
      const next = { open: word.open, since: new Date(since), firstAt: same && kept.firstAt ? kept.firstAt : new Date(now), takenAt: new Date(now) }
      const res = await Desktop.updateOne(
        { _id: desktopId, orgId, 'lastPresence.window.takenAt': kept?.takenAt ?? null },
        { $set: { 'lastPresence.window': next } },
      )
      if (res.matchedCount) return true
    }
  } catch (e) {
    if (e instanceof HomeElsewhereError) return false
    throw e
  }
  return false
}

// ── The page's word ────────────────────────────────────────────────────────────────────────────

export interface PageWordInput {
  load: string
  seq: number
  state: PageState
  build?: string
  /** When the page loaded, by the till's clock. */
  loadedAt?: string
}

/**
 * What became of a page's word. `taken` is false for an older word of its load, acknowledged and not acted on, and
 * for a word that names no till. `till` says the word was tied to its till by the till's credential. `lost`: the
 * row's compare-and-set lost to other processes every time, so nothing was kept and the page must say it again
 * (the routes answer 503, never "taken: false", which the page would count as heard).
 */
export interface PageWordTaken { taken: boolean; till: boolean; lost?: true }

/**
 * Keep a page's word on its till's row: the row of the till whose credential it carried (`desktopId`), else the row
 * of the till that carries one of the devices it names, else, for a page's "done" that names neither, the row that
 * keeps a word of its load. ⚠ A row the home guard refuses (an org freezing or frozen for a move) takes nothing, and
 * the refusal is thrown (`HomeElsewhereError`, answered 409 `org_home_elsewhere`): never answered as heard, or the page
 * would stop saying it. Its tills hold meanwhile (`home_frozen`).
 */
export async function takePageWord(
  orgId: string,
  input: PageWordInput,
  who: { desktopId?: string; deviceIds: string[] },
  now = Date.now(),
): Promise<PageWordTaken> {
  const byToken = !!who.desktopId
  // An idle word with neither a credential nor a device is a page's "done" in a browser: it ends that page's own
  // word, on whichever till's row the hub keeps it, and names nothing else. The load is the page's own, never sent
  // anywhere but here.
  const where: Record<string, unknown> = byToken
    ? { _id: who.desktopId, orgId, status: 'active' }
    : who.deviceIds.length
      ? { orgId, status: 'active', fiscalDeviceIds: { $in: who.deviceIds } }
      : { orgId, status: 'active', 'lastPresence.words.load': input.load }
  if (!byToken && !who.deviceIds.length && input.state !== 'idle') return { taken: false, till: false }

  for (let i = 0; i < TRIES; i++) {
    const row: any = await Desktop.findOne(where, { 'lastPresence.words': 1, 'lastPresence.wordsRev': 1, 'lastPresence.page': 1 }).lean()
    if (!row) return { taken: false, till: false }
    const words: ITillWord[] = row.lastPresence?.words ?? []
    const same = words.find(w => w.load === input.load)
    if (same && same.seq >= input.seq) return { taken: false, till: byToken }

    const loadedAt = ms(input.loadedAt)
    // ⚠ A word in hand keeps the devices its load's last word named: in a till's window each word goes on the till's
    // route first (naming none) and then on the person's (naming the device), so a word that replaced them would free,
    // whenever the person's route fails (a lapsed session, a 5xx, a 403), the till that carries the device it prints
    // on. Its "done" (idle) clears them.
    const deviceIds = input.state === 'idle'
      ? who.deviceIds
      : [...new Set([...who.deviceIds, ...(same && same.state !== 'idle' ? (same.deviceIds ?? []).map(String) : [])])]
    const word: ITillWord = {
      load: input.load,
      seq: input.seq,
      state: input.state,
      ...(input.build ? { build: input.build } : {}),
      ...(loadedAt !== undefined ? { loadedAt: new Date(loadedAt) } : {}),
      deviceIds,
      byToken,
      at: new Date(now),
      expiresAt: new Date(now + WORD_LIFE_MS),
    }
    const next = boundWords([word, ...words.filter(w => w.load !== input.load)], now)
    const set: Record<string, unknown> = { 'lastPresence.words': next, 'lastPresence.wordsRev': (row.lastPresence?.wordsRev ?? 0) + 1 }
    if (byToken) {
      // The till's own page: the build of its newest load, and when it last spoke, whichever load spoke.
      const page = row.lastPresence?.page
      set['lastPresence.page.at'] = new Date(now)
      if (pageLoadIsNewer(page, input.load, loadedAt, now)) {
        set['lastPresence.page.load'] = input.load
        set['lastPresence.page.build'] = input.build ?? ''
        set['lastPresence.page.loadedAt'] = loadedAt !== undefined ? new Date(loadedAt) : null
        if (page?.load && page.load !== input.load) {
          set['lastPresence.page.takenAt'] = new Date(now)
          set['lastPresence.page.left'] = [page.load, ...(page.left ?? []).filter((l: string) => l !== input.load)].slice(0, MAX_WORDS)
        } else if (!page?.load) set['lastPresence.page.takenAt'] = new Date(now)
      }
    }
    const res = await Desktop.updateOne({ _id: row._id, orgId, 'lastPresence.wordsRev': row.lastPresence?.wordsRev ?? null }, { $set: set })
    if (res.matchedCount) return { taken: true, till: byToken }
  }
  return { taken: false, till: byToken, lost: true }
}

const newestFirst = (a: ITillWord, b: ITillWord) => (ms(b.at) ?? 0) - (ms(a.at) ?? 0)

/**
 * The words a till's row keeps (exported for the tests). The expired go first, then the idle ones, oldest first, to
 * keep `MAX_WORDS`; ⚠ a live word in hand is never dropped, since dropping it would free a till with a sale or a storno
 * in hand. Beyond `MAX_IN_HAND` of them, the oldest are folded into one word per state (`FOLDED_LOAD`), which names
 * every device they named and lasts until the last of them expires: it can only hold, and no page's "done" ends it.
 */
export function boundWords(words: ITillWord[], now: number): ITillWord[] {
  const live = words.filter(w => (ms(w.expiresAt) ?? 0) > now).sort(newestFirst)
  let inHand = live.filter(w => w.state !== 'idle')
  const idle = live.filter(w => w.state === 'idle')
  if (inHand.length > MAX_IN_HAND) {
    // Two places kept for the folded words, one per state, so the bound holds whatever it folds.
    const folded = inHand.slice(MAX_IN_HAND - 2)
    inHand = [...inHand.slice(0, MAX_IN_HAND - 2), ...(['sale', 'storno'] as const).flatMap(state => foldWords(folded.filter(w => w.state === state), state))]
  }
  return [...inHand, ...idle.slice(0, Math.max(0, MAX_WORDS - inHand.length))].sort(newestFirst)
}

function foldWords(words: ITillWord[], state: 'sale' | 'storno'): ITillWord[] {
  if (!words.length) return []
  const latest = (pick: (w: ITillWord) => Date | string | undefined) => new Date(Math.max(...words.map(w => ms(pick(w)) ?? 0)))
  return [{
    load: `${FOLDED_LOAD}-${state}`,
    seq: 0,
    state,
    deviceIds: [...new Set(words.flatMap(w => (w.deviceIds ?? []).map(String)))],
    byToken: words.some(w => w.byToken),
    at: latest(w => w.at),
    expiresAt: latest(w => w.expiresAt),
  }]
}

/**
 * Whether a word's load is the till's page now, over the load kept (row 93): the same load; a load that names no
 * moment of its own (taken by its arrival); a later load by the till's clock; or, by that clock an earlier one,
 * once 30 s have passed since the hub took the load kept, since no word is on its way that long and the till's
 * clock was set back. A load the page has left (replaced by a later one) never comes back: its word was late.
 * ⚠ Never by the load's moment alone: a page loaded after the till's clock was set back names an earlier moment
 * than the page it replaced, and its build would never be read, nor its till listed as waiting for a reload of it.
 */
export function pageLoadIsNewer(
  page: { load?: string; loadedAt?: Date | string | null; takenAt?: Date | string | null; at?: Date | string | null; left?: string[] } | null | undefined,
  load: string,
  loadedAt: number | undefined,
  now: number,
): boolean {
  if (!page?.load || page.load === load) return true
  if (page.left?.includes(load)) return false
  if (loadedAt === undefined) return true
  // A row from before `takenAt` was kept: the last word's arrival stands for it.
  return clockWordIsNewer({ placed: ms(page.loadedAt), takenAt: ms(page.takenAt) ?? ms(page.at) }, loadedAt, now)
}

// ── Rows 5 and 76: marks a version without them did not keep ───────────────────────────────────

type SeenRow = { lastSeenAt?: Date | string | null; lastPresence?: { heardAt?: Date | string | null } | null } | null | undefined

/** What every write of this version that says a till was seen sets: `lastSeenAt` and `heardAt`, the same moment. */
export function seenNow(now: Date): { lastSeenAt: Date; 'lastPresence.heardAt': Date } {
  return { lastSeenAt: now, 'lastPresence.heardAt': now }
}

/**
 * Whether the marks of a till's page and window can be trusted: every write of `lastSeenAt` since was by a version that
 * keeps them (`heardAt` the same moment). A row never seen has nothing to doubt.
 */
export function marksTrusted(row: SeenRow): boolean {
  const seen = ms(row?.lastSeenAt)
  return seen === undefined || seen === ms(row?.lastPresence?.heardAt)
}

/**
 * The marks to clear, as an `$unset`, when a version without them wrote the row since (`marksTrusted`), else null: the
 * page's spoken moments (it must speak again), the run of connections, and the window the shell said (its `firstAt`
 * would go on from before). ⚠ Never the words: a word in hand can only hold its till.
 */
export function marksOfAnotherVersion(row: SeenRow): Record<string, ''> | null {
  if (marksTrusted(row)) return null
  return { 'lastPresence.page.at': '', 'lastPresence.page.loadedAt': '', 'lastPresence.connectedSince': '', 'lastPresence.window': '' }
}

/**
 * Since when a shell has been connected without a break (row 40), for a shell that says nothing of its window: at a
 * new connection, the run it continues when its till was seen within the last 90 s (a reconnect after a short
 * break, whose page goes on), else the new connection. The window of such a shell is that run; its reconnect is
 * still `connectedAt`, which holds its till until its page's first word since.
 */
export function connectionSince(
  row: { lastSeenAt?: Date | string | null; lastPresence?: { connectedAt?: Date | string | null; connectedSince?: Date | string | null } | null } | null | undefined,
  now: number,
): Date {
  const seen = ms(row?.lastSeenAt)
  const run = ms(row?.lastPresence?.connectedSince) ?? ms(row?.lastPresence?.connectedAt)
  // ⚠ Never across a version that did not keep the run (`marksTrusted`): its page may have gone back meanwhile.
  return run !== undefined && seen !== undefined && now - seen <= CONNECTED_SEEN_MS && marksTrusted(row as SeenRow) ? new Date(run) : new Date(now)
}

// ── The answer ─────────────────────────────────────────────────────────────────────────────────

interface Window { open: boolean; since: number | null; firstAt: number | null; from: 'shell' | 'connection' }

/**
 * The till's window: as its shell said it since its present connection, else its connection itself (a shell from
 * before "The turn" says nothing, and its window counts as open for as long as it stays connected): the run of its
 * connections across a reconnect within 90 s (`connectionSince`), so that a page that spoke before a short break of
 * its shell's link is not taken for one that never spoke. Its reconnect still holds it (`shell_reconnected`).
 */
export function windowOf(row: any, now: number): Window {
  const lp = row?.lastPresence ?? {}
  const connectedAt = ms(lp.connectedAt) ?? null
  const w = lp.window
  // Seen within the presence's own limit: a connected shell beats every 30 s, and its beat is written, so this does not
  // close its window. ⚠ Not while its org writes nothing here (freezing, frozen): its beat is refused, and this closes
  // the window of a till that is there. Such a till holds by `home_frozen` instead (`decideTillSells`).
  const seen = now - (ms(row?.lastSeenAt) ?? 0) <= CONNECTED_SEEN_MS
  if (w && ms(w.takenAt) !== undefined && (connectedAt === null || ms(w.takenAt)! >= connectedAt)) {
    // A till switched off with its window open, or cut off for good: the hub cannot reach it, and it sells nothing
    // through that window. Its presence reads it as gone, and so does its window.
    return { open: !!w.open && seen, since: ms(w.since) ?? null, firstAt: ms(w.firstAt) ?? ms(w.takenAt) ?? null, from: 'shell' }
  }
  const connected = !!lp.connId && seen
  const run = ms(lp.connectedSince) ?? connectedAt
  // A run kept from an earlier connection never starts after this one.
  const since = run !== null && connectedAt !== null ? Math.min(run, connectedAt) : run ?? connectedAt
  return { open: connected, since: connected ? since : null, firstAt: connected ? since : null, from: 'connection' }
}

/**
 * Whether its own page has spoken since its window opened: by the hub's clock, or by the till's own clock. Never by
 * marks a version without them may have outlived (`marksTrusted`), and never by a word from before the hub's start
 * (`hubSince`): a version from before may have served its page in between, its shell's presence never reaching it.
 */
function spokeSinceWindow(row: any, win: Window, hubSince: number | null): boolean {
  if (!marksTrusted(row)) return false
  const page = row?.lastPresence?.page
  const at = ms(page?.at)
  if (at === undefined) return false
  if (hubSince !== null && at < hubSince) return false
  if (win.firstAt !== null && at >= win.firstAt) return true
  const loadedAt = ms(page?.loadedAt)
  return win.from === 'shell' && win.since !== null && loadedAt !== undefined && loadedAt >= win.since - SAME_CLOCK_SLACK_MS
}

/** The words live now that hold this till: its own row's, and any till's that name a device it carries. */
function wordsHolding(row: any, others: any[], devices: Set<string>, now: number): ITillWord[] {
  const live = (w: ITillWord) => w.state !== 'idle' && (ms(w.expiresAt) ?? 0) > now
  const own = (row?.lastPresence?.words ?? []).filter(live)
  const theirs = others.flatMap(o => (o.lastPresence?.words ?? []).filter((w: ITillWord) => live(w) && w.deviceIds?.some(d => devices.has(String(d)))))
  return [...own, ...theirs]
}

/**
 * Does this till sell. `receiptOpen` asks the process that holds a device (the API's `till-receipts.ts`);
 * `servedBuild` is the build the hub serves now, for `waitingForReload`. Null when the till is not this org's.
 */
export async function tillSells(
  orgId: string,
  desktopId: string,
  opts: { receiptOpen: ReceiptOpen; servedBuild?: string | null; now?: number; cloud?: boolean },
): Promise<TillSells | null> {
  const now = opts.now ?? Date.now()
  noteHubAnswering(now)
  const row: any = await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }, { fiscalDeviceIds: 1, lastSeenAt: 1, keyRotatedAt: 1, lastPresence: 1 }).lean()
  if (!row) return null
  // #1287: the devices its shell still holds count beside those it is assigned: one just taken off it may be printing.
  row.fiscalDeviceIds = await devicesOfTill(orgId, row)
  const devices = new Set<string>(row.fiscalDeviceIds)
  const others: any[] = devices.size
    ? await Desktop.find({ orgId, _id: { $ne: row._id }, 'lastPresence.words.deviceIds': { $in: [...devices] } }, { 'lastPresence.words': 1 }).lean()
    : []
  const receipts = await Promise.all([...devices].map(d => opts.receiptOpen(orgId, d).catch(() => /* unknown, which `receipt_unknown` counts as selling */ null)))
  // Its org writes nothing here now, by the home guard's own test (homed on another node too): a heartbeat is refused,
  // a word too. A home that cannot be read holds as well.
  const frozen = await isHomeHere(orgId).then(here => !here, () => true)
  // Since when it writes here: its home record's last change (a move, a thaw), or the release of a hold.
  const writableSince = frozen ? null : await homeOf(orgId).then(h => h.since ?? null, () => null)
  return decideTillSells(row, others, receipts, { now, cloud: opts.cloud ?? nodeRole() === 'global', servedBuild: opts.servedBuild ?? null, hubSince: hubAnsweringSince, clockSteppedAt, frozen, writableSince })
}

/** The answer from what was read (exported for the tests). */
export function decideTillSells(
  row: any,
  others: any[],
  receipts: Array<boolean | null>,
  ctx: {
    now: number; cloud: boolean; servedBuild: string | null; hubSince: number | null; clockSteppedAt?: number | null
    frozen?: boolean; writableSince?: number | null
  },
): TillSells {
  const { now } = ctx
  const why: TillSellsReason[] = []
  const spokeAt = ms(row.lastPresence?.page?.at)
  const devices = new Set<string>((row.fiscalDeviceIds ?? []).map(String))
  /** Within 90 s of `t`, and its page has not spoken since (row 40's rule). */
  const unheardSince = (t: number | null | undefined) => t != null && now - t < WORD_LIFE_MS && !(spokeAt !== undefined && spokeAt >= t)
  /**
   * After the hub's start or a thaw: a till that carries a device holds the full 90 s, its own page's word or not
   * (see the header); one with none, until its page's first word since.
   */
  const heldAfter = (t: number | null | undefined) => devices.size > 0 ? t != null && now - t < WORD_LIFE_MS : unheardSince(t)
  if (ctx.frozen) why.push('home_frozen')
  // Its org writes here again: its window reads as closed until its shell's next beat, and its page's words were
  // refused meanwhile. Window open or not, it holds until its page's first word since, 90 s at most.
  else if (heldAfter(ctx.writableSince)) why.push('home_thawed')
  if (receipts.some(r => r === true)) why.push('receipt_open')
  if (receipts.some(r => r === null)) why.push('receipt_unknown')
  const held = wordsHolding(row, others, devices, now)
  if (held.some(w => w.state === 'sale')) why.push('sale_in_hand')
  if (held.some(w => w.state === 'storno')) why.push('storno_in_hand')

  const win = windowOf(row, now)
  const page = row.lastPresence?.page
  const spoke = spokeSinceWindow(row, win, ctx.hubSince)
  let waitingForReload: TillSells['waitingForReload'] = null
  // A step of the server's clock is the hub's start for every till, its window read open or not: the step aged its
  // beats too, and its window reads closed until its shell's next one.
  if (!win.open && heldAfter(ctx.clockSteppedAt)) why.push('hub_started')
  if (win.open) {
    if (ctx.cloud) why.push('cloud_window_open')
    else {
      if (!spoke) why.push('page_unheard')
      if (heldAfter(ctx.hubSince)) why.push('hub_started')
      if (unheardSince(ms(row.lastPresence?.connectedAt) ?? null)) why.push('shell_reconnected')
      // Its page last spoke before its key was rotated: every request of its window is refused until its shell's proxy
      // renews its token, and what it holds cannot be said. It adds no listing of its own (a reload is refused the
      // same): a page of another build than the one served is still listed `other_build`, as it was before.
      const rotated = ms(row.keyRotatedAt)
      // The same moment holds too: which came first cannot be told.
      if (spoke && rotated !== undefined && spokeAt !== undefined && spokeAt <= rotated) why.push('key_rotated')
    }
  }
  // What the Desktops page lists. Never a till registered to the cloud: its page's word names no till, so the hub
  // knows nothing of its page, and its till takes its turn only at its shell's start, before its window opens.
  // ⚠ While its org writes nothing here, and after it does again until its shell's first beat since (90 s at most),
  // the window listed is the one as it stood at its last beat written (`lastSeenAt`): the beats refused meanwhile would
  // close it, and drop from the list a till that is there. A hub's start after that beat is not counted against its
  // page either: its words were refused since. ⚠ So a till switched off during the freeze stays listed for the whole
  // freeze, as it stood: the safe direction (a list that waits for a till that is gone), never one dropped that is there.
  const lastBeat = ms(row.lastSeenAt)
  const beatsRefused = lastBeat !== undefined
    && (!!ctx.frozen || (ctx.writableSince != null && now - ctx.writableSince < WORD_LIFE_MS && lastBeat < ctx.writableSince))
  const listWin = beatsRefused ? windowOf(row, lastBeat) : win
  const listHubSince = beatsRefused && ctx.hubSince !== null && ctx.hubSince > lastBeat ? null : ctx.hubSince
  const listSpoke = beatsRefused ? spokeSinceWindow(row, listWin, listHubSince) : spoke
  if (listWin.open && !ctx.cloud) {
    // Unheard, listed once one idle period of its page's word has passed since its window opened and since the
    // hub's start: a word that landed just before either is said again within it (the till holds meanwhile).
    // ⚠ A hub that started (or whose clock stepped) after its page's last word and before its org's thaw: the page's
    // words were refused in between, so it is not listed until one idle period after the thaw (its first word since
    // ends it), or an idle page would be listed the moment its shell's first beat since is written.
    const refusedSinceHub = ctx.writableSince != null && ctx.hubSince != null && ctx.hubSince <= ctx.writableSince
      && spokeAt !== undefined && spokeAt < ctx.hubSince
    const listFrom = Math.max(listWin.firstAt ?? now, listHubSince ?? 0, refusedSinceHub ? ctx.writableSince! : 0)
    const otherBuild = !!ctx.servedBuild && page?.build !== ctx.servedBuild
    if (!listSpoke) {
      // Within that period, a page whose build the row knows and which is not the one served is listed at once (a
      // hub's start, a step of its clock, a reconnect after more than 90 s): only a page whose build is not known waits.
      if (now - listFrom >= UNHEARD_LISTED_AFTER_MS) waitingForReload = 'unheard'
      else if (otherBuild && typeof page?.build === 'string') waitingForReload = 'other_build'
    } else if (otherBuild) waitingForReload = 'other_build'
  }
  return {
    desktopId: String(row._id),
    sells: why.length > 0,
    why,
    window: { open: win.open, since: win.since !== null ? new Date(win.since).toISOString() : null, from: win.from },
    page: { build: page?.build || null, spokeAt: spokeAt !== undefined ? new Date(spokeAt).toISOString() : null },
    waitingForReload,
  }
}
