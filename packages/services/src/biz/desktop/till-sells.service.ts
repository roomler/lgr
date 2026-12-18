import { Desktop, type ITillWord } from 'db/models'
import { HomeElsewhereError } from 'db/home/home'
import { nodeRole } from 'config'

/**
 * #1286, "The server knows which till sells" (`docs/architecture/updates-without-a-gap.md`): the hub's one answer
 * to "does this till sell", which the turn of the tills' updates reads, and what it is made of.
 *
 * - **The page's word.** The sale page says what it holds (`idle`, a `sale`, a `storno`) at its load, again every
 *   30 s while something is in hand, and when it is done. Each word names the page's build and its load, and
 *   counts on within that load. The hub keeps it for 90 s on the till's row, in the database, where every process
 *   reads it: on the row of the till whose token it carried (the loopback proxy stamps it behind a shop's server),
 *   or, with none, of the till that carries the device it names. The latest of each load is kept, and an older one,
 *   delayed on its way, is acknowledged and not acted on (row 93).
 * - **The till's window.** Whether it is open, and since when, as the shell says it in its report and heartbeat. A
 *   shell that says nothing has its window open from its connection to the presence socket, for as long as it stays
 *   connected. A word placed by the till's clock is kept by that moment, but one that arrives more than 30 s after
 *   the one kept is taken whatever it says: no report is on its way that long, so that clock was set back (row 93).
 * - **The answer** (`tillSells`): a receipt open on a device the till carries, asked of the process that holds it;
 *   a sale or a storno in hand in a page whose word names this till or a device it carries; and, while its window
 *   is open, a page that has said nothing since that window opened (a page from before this block), the 90 s after
 *   the hub's first answer since its start and after its shell's reconnect until its page's first word since
 *   (row 40), and a till registered to the cloud, whose page's word can name no till.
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
/** The words a till's row keeps at most: the live ones, the latest of each load. */
const MAX_WORDS = 8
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
  /** Its window is open and its page has said no word since it opened: a page from before this block. */
  | 'page_unheard'
  /** Within 90 s of the hub's first answer since its start, and its page has not spoken since. */
  | 'hub_started'
  /** Within 90 s of its shell's reconnect, and its page has not spoken since. */
  | 'shell_reconnected'
  /** Registered to the cloud, whose page's word names no till: selling whenever its window is open. */
  | 'cloud_window_open'

/** The answer. `sells` is true when any reason holds. */
export interface TillSells {
  desktopId: string
  sells: boolean
  why: TillSellsReason[]
  window: { open: boolean; since: string | null; from: 'shell' | 'connection' }
  page: { build: string | null; spokeAt: string | null }
  /** The Desktops page lists such a till as waiting for a reload of its page, while its window is open. */
  waitingForReload: null | 'unheard' | 'other_build'
}

/** What a device's holder says of an open receipt: true, false, or null when it could not be asked. */
export type ReceiptOpen = (orgId: string, deviceId: string) => Promise<boolean | null>

// ── The hub's first answer since its start ─────────────────────────────────────────────────────

let hubAnsweringSince: number | null = null

/**
 * The hub's first answer since its start (row 40): not the process's start, since the API runs its migrations
 * before it listens. Called on every request (cheap), and by `tillSells` itself.
 */
export function noteHubAnswering(now = Date.now()): void {
  if (hubAnsweringSince === null) hubAnsweringSince = now
}

/** Tests only: the hub as just started (`at`), or as never having answered (null). */
export function setHubAnsweringSince(at: number | null): void {
  hubAnsweringSince = at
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
 */
export function reportIsNewer(
  kept: { seq?: number; clientTime?: Date | string; takenAt?: Date | string } | null | undefined,
  input: { seq?: number; clientTime?: string },
  now: number,
): boolean {
  if (!kept) return true
  if (typeof input.seq === 'number' && typeof kept.seq === 'number') return input.seq > kept.seq
  const placed = ms(input.clientTime)
  if (placed === undefined) return true
  return clockWordIsNewer({ placed: ms(kept.clientTime), takenAt: ms(kept.takenAt) }, placed, now)
}

/**
 * A report's ordering, and what only the latest report may write (`versionSet`: its version, OS, capabilities),
 * written in one step with the mark of the report kept. False: an older report, acknowledged and not acted on.
 */
export async function takeReport(
  desktop: { _id: unknown; orgId: unknown; lastPresence?: any },
  input: { seq?: number; clientTime?: string },
  versionSet: Record<string, unknown>,
  now = Date.now(),
): Promise<boolean> {
  let kept = desktop.lastPresence?.report
  for (let i = 0; i < TRIES; i++) {
    if (!reportIsNewer(kept, input, now)) return false
    const mark = {
      ...(typeof input.seq === 'number' ? { seq: input.seq } : {}),
      ...(ms(input.clientTime) !== undefined ? { clientTime: new Date(ms(input.clientTime)!) } : {}),
      takenAt: new Date(now),
    }
    const res = await Desktop.updateOne(
      { _id: desktop._id, orgId: desktop.orgId, 'lastPresence.report.takenAt': kept?.takenAt ?? null },
      { $set: { ...versionSet, 'lastPresence.report': mark } },
    )
    if (res.matchedCount) return true
    const row: any = await Desktop.findOne({ _id: desktop._id, orgId: desktop.orgId }, { 'lastPresence.report': 1 }).lean()
    if (!row) return false
    kept = row.lastPresence?.report
  }
  return false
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
 * Keep a page's word on its till's row: the row of the till whose token it carried (`desktopId`), else the row of
 * the till that carries one of the devices it names. `taken` is false for an older word of its load, acknowledged
 * and not acted on, and for a word that names no till. `till` says the word was tied to its till by the token.
 */
export async function takePageWord(
  orgId: string,
  input: PageWordInput,
  who: { desktopId?: string; deviceIds: string[] },
  now = Date.now(),
): Promise<{ taken: boolean; till: boolean }> {
  const byToken = !!who.desktopId
  const where: Record<string, unknown> = byToken
    ? { _id: who.desktopId, orgId, status: 'active' }
    : { orgId, status: 'active', fiscalDeviceIds: { $in: who.deviceIds } }
  if (!byToken && !who.deviceIds.length) return { taken: false, till: false }

  for (let i = 0; i < TRIES; i++) {
    const row: any = await Desktop.findOne(where, { 'lastPresence.words': 1, 'lastPresence.wordsRev': 1, 'lastPresence.page': 1 }).lean()
    if (!row) return { taken: false, till: false }
    const words: ITillWord[] = row.lastPresence?.words ?? []
    const same = words.find(w => w.load === input.load)
    if (same && same.seq >= input.seq) return { taken: false, till: byToken }

    const loadedAt = ms(input.loadedAt)
    const word: ITillWord = {
      load: input.load,
      seq: input.seq,
      state: input.state,
      ...(input.build ? { build: input.build } : {}),
      ...(loadedAt !== undefined ? { loadedAt: new Date(loadedAt) } : {}),
      deviceIds: who.deviceIds,
      byToken,
      at: new Date(now),
      expiresAt: new Date(now + WORD_LIFE_MS),
    }
    const next = [word, ...words.filter(w => w.load !== input.load && ms(w.expiresAt)! > now)]
      .sort((a, b) => ms(b.at)! - ms(a.at)!)
      .slice(0, MAX_WORDS)
    const set: Record<string, unknown> = { 'lastPresence.words': next, 'lastPresence.wordsRev': (row.lastPresence?.wordsRev ?? 0) + 1 }
    if (byToken) {
      // The till's own page: the build of its newest load, and when it last spoke, whichever load spoke.
      const page = row.lastPresence?.page
      const newerLoad = !page?.load || page.load === input.load || (loadedAt ?? 0) >= (ms(page.loadedAt) ?? 0)
      set['lastPresence.page.at'] = new Date(now)
      if (newerLoad) {
        set['lastPresence.page.load'] = input.load
        set['lastPresence.page.build'] = input.build ?? ''
        if (loadedAt !== undefined) set['lastPresence.page.loadedAt'] = new Date(loadedAt)
      }
    }
    const res = await Desktop.updateOne({ _id: row._id, orgId, 'lastPresence.wordsRev': row.lastPresence?.wordsRev ?? null }, { $set: set })
    if (res.matchedCount) return { taken: true, till: byToken }
  }
  return { taken: false, till: byToken }
}

// ── The answer ─────────────────────────────────────────────────────────────────────────────────

interface Window { open: boolean; since: number | null; firstAt: number | null; from: 'shell' | 'connection' }

/**
 * The till's window: as its shell said it since its present connection, else its connection itself (a shell from
 * before "The turn" says nothing, and its window counts as open for as long as it stays connected).
 */
export function windowOf(row: any, now: number): Window {
  const lp = row?.lastPresence ?? {}
  const connectedAt = ms(lp.connectedAt) ?? null
  const w = lp.window
  if (w && ms(w.takenAt) !== undefined && (connectedAt === null || ms(w.takenAt)! >= connectedAt)) {
    return { open: !!w.open, since: ms(w.since) ?? null, firstAt: ms(w.firstAt) ?? ms(w.takenAt) ?? null, from: 'shell' }
  }
  const connected = !!lp.connId && now - (ms(row?.lastSeenAt) ?? 0) <= CONNECTED_SEEN_MS
  return { open: connected, since: connected ? connectedAt : null, firstAt: connected ? connectedAt : null, from: 'connection' }
}

/** Whether its own page has spoken since its window opened: by the hub's clock, or by the till's own clock. */
function spokeSinceWindow(row: any, win: Window): boolean {
  const page = row?.lastPresence?.page
  const at = ms(page?.at)
  if (at === undefined) return false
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
  const row: any = await Desktop.findOne({ _id: desktopId, orgId, status: 'active' }, { fiscalDeviceIds: 1, lastSeenAt: 1, lastPresence: 1 }).lean()
  if (!row) return null
  const devices = new Set<string>((row.fiscalDeviceIds ?? []).map(String))
  const others: any[] = devices.size
    ? await Desktop.find({ orgId, _id: { $ne: row._id }, 'lastPresence.words.deviceIds': { $in: [...devices] } }, { 'lastPresence.words': 1 }).lean()
    : []
  const receipts = await Promise.all([...devices].map(d => opts.receiptOpen(orgId, d).catch(() => /* unknown, which `receipt_unknown` counts as selling */ null)))
  return decideTillSells(row, others, receipts, { now, cloud: opts.cloud ?? nodeRole() === 'global', servedBuild: opts.servedBuild ?? null, hubSince: hubAnsweringSince })
}

/** The answer from what was read (exported for the tests). */
export function decideTillSells(
  row: any,
  others: any[],
  receipts: Array<boolean | null>,
  ctx: { now: number; cloud: boolean; servedBuild: string | null; hubSince: number | null },
): TillSells {
  const { now } = ctx
  const why: TillSellsReason[] = []
  if (receipts.some(r => r === true)) why.push('receipt_open')
  if (receipts.some(r => r === null)) why.push('receipt_unknown')
  const devices = new Set<string>((row.fiscalDeviceIds ?? []).map(String))
  const held = wordsHolding(row, others, devices, now)
  if (held.some(w => w.state === 'sale')) why.push('sale_in_hand')
  if (held.some(w => w.state === 'storno')) why.push('storno_in_hand')

  const win = windowOf(row, now)
  const page = row.lastPresence?.page
  const spokeAt = ms(page?.at)
  const spoke = spokeSinceWindow(row, win)
  let waitingForReload: TillSells['waitingForReload'] = null
  if (win.open) {
    if (ctx.cloud) why.push('cloud_window_open')
    else {
      if (!spoke) why.push('page_unheard')
      const unheardSince = (t: number | null) => t !== null && now - t < WORD_LIFE_MS && !(spokeAt !== undefined && spokeAt >= t)
      if (unheardSince(ctx.hubSince)) why.push('hub_started')
      if (unheardSince(ms(row.lastPresence?.connectedAt) ?? null)) why.push('shell_reconnected')
    }
    // What the Desktops page lists, on every hub: a cloud till sells while its window is open, and still waits for a
    // reload of its page all the same.
    if (!spoke) waitingForReload = 'unheard'
    else if (ctx.servedBuild && page?.build !== ctx.servedBuild) waitingForReload = 'other_build'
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
