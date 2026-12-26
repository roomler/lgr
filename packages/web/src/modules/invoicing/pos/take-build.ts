/**
 * FR-20.129 (#1293; `docs/architecture/updates-without-a-gap.md`, "Versions side by side"): the sale page takes the build
 * served by itself, a newer or an older one (after a way back), between two sales. A till can stay on this page for days
 * and never move to another, so the built rule (`web/src/stale.ts`) never fires there.
 *
 * - **When**: right after a sale is done, or after 2 minutes with an empty cart. Never with a sale in hand, a dialog open,
 *   anything loading, a command on its way to this page's printer, or a touch since the attempt began.
 * - **Which build**: one that alone has answered for 2 minutes, that this server names three times in a row, and that the
 *   page it serves carries. While a deploy has two pods answering, nothing is loaded.
 * - **One load from one build to another in 12 hours**, in this tab (`mayLoad`): the way back to a build this tab took before is taken,
 *   while a cache that still hands out the old page, or two builds served in turn, never make a loop. The shell still offers the load
 *   (`newBuild`), and a person may press it as often as they like.
 * - **A page that holds a printer's port asks the hub** (rows 77, 78, 90): from its yes nothing prints on the device until a
 *   bridge registers it again, for 2 minutes at most. From the yes this page carries no new command. When it does not
 *   reload after all it carries commands again FIRST, then gives the yes back, and says so until the hub has heard it.
 * - **An API that does not know the question** (the version before's, after a way back) has said no: the page keeps its port
 *   and sells on, and the shell offers the load. Only the hub can see a receipt open on the device.
 */
export const QUIET_MS = 120_000
export const SETTLED_MS = 120_000
/** How often this page asks which build is served: an idle till asks the server for nothing else. */
export const LOOK_MS = 30_000
export const LOOKS = 3
/** How long what is loading or on its way to the printer may still take before the hub is asked. */
export const CALM_MS = 5_000
export const ANSWER_MS = 10_000
/** How long a command still on its way after the yes may take. */
export const CARRY_MS = 10_000
/** A yes older than this, by either clock, is not used: a machine that slept wakes with the hub's 2 minutes over. */
export const YES_GOOD_MS = 60_000
/** A load that has not come by then is called off, and the page goes on. */
export const LOAD_MS = 20_000
export const SAY_AGAIN_MS = 5_000
export const SAY_AGAIN_LATER_MS = 30_000
/** The hub's refusal is over by itself after this (`fiscal/device-turn.ts#PAGE_YES_MS`). */
export const HUB_YES_MS = 120_000

/**
 * How long a load by itself from one build to another counts. A rollout that hangs, or two pods with two builds, can last for hours:
 * a till then loads once each way and stays, and takes the build served the next day by itself.
 */
export const COUNTS_MS = 12 * 60 * 60_000
/** A load this tab made by itself: from the build it had, for the one served, by the wall's clock. */
export interface Load { from: string; to: string; at: number }

const counts = (load: Load, wall: number) => Math.abs(wall - load.at) < COUNTS_MS
/**
 * ⚠ The build alone does not say it: a tab that is open for days took it once, and would refuse the way back to it. The two together
 * do: whatever is served, `n` builds make `n × (n - 1)` loads in 12 hours at most, and a page that did not change makes one.
 */
export const mayLoad = (made: Load[], from: string, to: string, wall: number): boolean =>
  !made.some(l => l.from === from && l.to === to && counts(l, wall))
export const withLoad = (made: Load[], from: string, to: string, wall: number): Load[] =>
  [...made.filter(l => counts(l, wall) && !(l.from === from && l.to === to)), { from, to, at: wall }]

export interface TakeBuildEnv {
  /** A steady clock, and the wall's. */
  now(): number
  wall(): number
  sleep(ms: number): Promise<void>
  /** The build served that is not this page's, and since when nothing else has answered. */
  other(): { build: string; since: number } | null
  servedNow(): Promise<string | null>
  pageServedNow(): Promise<string | null>
  /** A sale, a dialog, a form with edits. */
  inHand(): boolean
  loading(): boolean
  bridge: {
    holds(): Promise<'none' | 'held' | 'unsure'>
    link(): unknown
    carrying(): boolean
    shut(): void
    openAgain(): void
  }
  /** A new name for each question. */
  name(): string
  ask(name: string): Promise<'yes' | 'no' | 'unknown'>
  /** `refused`: an answer that is no acknowledgement and will not become one (no such route, no right). */
  giveBack(name: string): Promise<'heard' | 'refused' | 'unknown'>
  /** This tab has loaded for it from the build it has, not long ago (`mayLoad`). */
  spent(build: string): boolean
  /** False when it cannot be written down: then nothing is loaded. */
  spend(build: string): boolean
  /** Another tab of this browser is not loading just now: the one without the port could take it from the one that prints. */
  alone(): boolean
  /** The page is going, or it is not after all: nothing is rung up meanwhile. */
  going(is: boolean): void
  reload(): void
  callOff(): void
}

export function createBuildTaker(env: TakeBuildEnv) {
  let active = true
  let quietSince = env.now()
  let afterSale = false
  let touches = 0
  let trying = false
  let lookedAt = env.now()
  let word: { name: string; at: number; again: number } | null = null
  let saying = false

  async function sayBack(): Promise<void> {
    if (!word || saying || env.now() < word.again) return
    saying = true
    const said = word
    const heard = await env.giveBack(said.name).catch((e: unknown) => {
      console.warn('[take build] the word was not said', e)
      return 'unknown' as const
    })
    saying = false
    const over = env.now() - said.at >= HUB_YES_MS
    if (heard === 'heard' || (heard === 'refused' && over)) word = null
    else said.again = env.now() + (over ? SAY_AGAIN_LATER_MS : SAY_AGAIN_MS)
  }

  function back(name: string): void {
    word = { name, at: env.now(), again: 0 }
    void sayBack()
  }

  async function attempt(build: string): Promise<void> {
    const began = touches
    const handsOff = () => active && touches === began && !env.inHand()
    /** Until nothing is on its way, for `ms` at most. */
    const calm = async (ms: number): Promise<boolean> => {
      const until = env.now() + ms
      while (handsOff() && (env.loading() || env.bridge.carrying()) && env.now() < until) await env.sleep(50)
      return handsOff() && !env.loading() && !env.bridge.carrying()
    }
    /** The load itself, with no wait between the last look and it. */
    const go = async (): Promise<void> => {
      if (!env.alone() || !env.spend(build)) return
      env.going(true)
      env.reload()
      await env.sleep(LOAD_MS)
      env.callOff()
      env.going(false)
    }

    if (!env.alone()) return
    for (let i = 0; i < LOOKS; i++) if (await env.servedNow() !== build) return
    if (await env.pageServedNow() !== build) return
    if (!await calm(CALM_MS)) return
    const holds = await env.bridge.holds()
    if (holds === 'unsure' || !handsOff()) return
    if (holds === 'none') return go()

    const link = env.bridge.link()
    if (!link || env.bridge.carrying()) return
    const name = env.name()
    const [asked, askedWall] = [env.now(), env.wall()]
    const answer = await env.ask(name)
    if (answer === 'no') return
    if (answer === 'yes') {
      env.bridge.shut()
      const ended = await calm(CARRY_MS)
      const good = Math.max(env.now() - asked, env.wall() - askedWall) < YES_GOOD_MS
      // Another link is another registration, and that ended the yes.
      if (ended && good && env.bridge.link() === link) await go()
      // Still here. ⚠ First the printer, then the word: a print let through by the word must find the printer open.
      env.bridge.openAgain()
    }
    back(name)
  }

  function tick(): void {
    void sayBack()
    if (!active) return
    const now = env.now()
    if (env.inHand()) {
      quietSince = now
      afterSale = false
    }
    if (trying) return
    if (now - lookedAt >= LOOK_MS) {
      lookedAt = now
      void env.servedNow()
    }
    const served = env.other()
    if (word || !served || now - served.since < SETTLED_MS || env.spent(served.build)) return
    if (env.inHand() || (!afterSale && now - quietSince < QUIET_MS)) return
    trying = true
    void attempt(served.build).catch((e: unknown) => console.warn('[take build] not taken', e)).finally(() => {
      trying = false
      afterSale = false
      quietSince = env.now()
    })
  }

  return {
    tick,
    /** A sale is done, and nothing about it is left to read as a warning. */
    saleDone(): void { afterSale = true },
    /** A key or a finger: this is no quiet moment. */
    touched(): void {
      touches++
      quietSince = env.now()
      afterSale = false
    },
    /** The view is gone: nothing is loaded from here on. A word not heard yet is still said (`owes`). */
    leave(): void { active = false },
    owes: (): boolean => !!word || trying,
  }
}
