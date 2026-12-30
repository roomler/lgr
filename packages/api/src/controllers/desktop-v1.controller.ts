import { Elysia, t } from 'elysia'
import { DesktopAuth } from '../auth/desktop-auth.service.js'
import { clientIp } from '../auth/client-ip.js'
import {
  DesktopError,
  enrollDesktop,
  issueDesktopToken,
  normalizeUpdateRecovery,
  reportSelf,
} from 'services/biz/desktop/desktop.service'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { Desktop, FiscalDevice } from 'db/models'
import { config, nodeRole } from 'config'
import { cachedRelease } from 'services/biz/desktop/release-cache'
import { currentLan } from 'services/biz/desktop/desktop.service'
import { takeWindowWord } from 'services/biz/desktop/till-sells.service'
import {
  BUSY_AGAIN_SEC, askTurn, legacyManifestTurn, noteReportedVersion, takeTurnWord,
  type TurnCtx, type TurnOffer, type WordTaken,
} from 'services/biz/desktop/till-turn.service'
import { markUpdateRequested } from 'services/biz/desktop/till-turn-tell.service'
import { readStop } from 'services/biz/desktop/till-turn-stop'
import { sameVersion, saysCrashLoop, takeCrashReport } from 'services/biz/desktop/till-turn-crash.service'
import { normalizeUpdateCheck, saysChecking, takeUpdateCheck } from 'services/biz/desktop/till-turn-check.service'
import { askBackTurn, normalizeBackAskHeard, noteLeft, takeBackAskHeard } from 'services/biz/desktop/till-turn-back.service'
import { noteWentBack } from 'services/biz/desktop/till-turn-went-back.service'
import { healthyAnswer, provePrinterByDevice } from 'services/biz/desktop/till-turn-proof.service'
import { onDesktopDeviceAnswered } from 'fiscal/fiscal-device.service'
import { CONFIRM_ANSWER_MS, TurnDeadlineError, confirmTurn, within } from 'services/biz/desktop/till-turn-confirm.service'
import { serverOnTrial } from 'services/biz/node/server-status'
import { HomeElsewhereError } from 'db/home/home'
import { outsideRequest } from 'db/home/request-context'
import { tillSellsHere } from '../lib/till-receipts.js'
import { yesParts } from '../lib/till-turn.js'
import { confirmAlone, takeAloneWord } from 'services/biz/desktop/till-yes-alone.service'
import { requestDesktopUpdate } from '../websocket/desktop.js'
import type { WordMade } from 'services/biz/desktop/till-turn-shut'
import { onGiveBack } from '../websocket/till-give-back.js'
import { logger } from 'services/logger'
import { parseVersion } from 'services/biz/desktop/version'
import {
  desktopDownloadPageUrl,
  DesktopDownloadError,
  updaterManifest,
} from 'services/biz/desktop/release-download'

/**
 * The routes whose caller is a **desktop** (FR-14.20, FR-14.23).
 *
 * ⚠ Three of these are in `public-routes.ts`, and each is public for the same reason `/auth/login`
 * is: it is what PRODUCES the credential. They are not unauthenticated — `enroll` is authenticated
 * by a single-use code, `token` by a signature over a nonce.
 */

/** Requests reaching here have a desktop; the guard refused everything else. */
type Ctx = { desktop: any }

function fail(status: any, e: unknown) {
  if (e instanceof DesktopError) return status(e.statusCode, { code: e.code, message: e.message })
  throw e
}

/**
 * Fetch the release manifest for a channel.
 *
 * ⚠ Returns `null` rather than throwing when nothing is configured or the feed is unreachable.
 * A failed update CHECK must never fail the desktop's other calls, and a till that cannot reach
 * a release feed is still a working till — it just has nothing new to install.
 */
async function fetchLatestRelease(channel: string, _desktop: any): Promise<unknown | null> {
  const base = config.desktop.releaseFeedUrl
  if (base) {
    try {
      const url = `${base.replace(/\/$/, '')}/${encodeURIComponent(channel)}.json`
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
      if (!res.ok) return null
      return await res.json()
    } catch {
      return null
    }
  }
  return configuredRelease(channel)
}

/**
 * The release this hub offers from its own configuration (#93).
 *
 * ⚠ **An external feed wins.** This is the fallback for a deployment that has nowhere to host
 * one — which was every deployment, which is why no till has ever been offered an update.
 *
 * ⚠ **The version is PARSED, and a bad one offers nothing.** `DESKTOP_RELEASE_VERSION` is typed
 * by a human into a configmap at promotion time, and `is_upgrade` on the shell side refuses a
 * version it cannot read — so a typo would be silently inert on every till with no sign of why.
 * It is better to refuse here, where the log line is attributable to the configuration change
 * that caused it.
 *
 * ⚠ Only the `stable` channel is served from configuration. A deployment running beta tills
 * needs a real feed, and asking for one here gets `null` rather than stable-pretending-to-be-beta.
 */
export function configuredRelease(channel: string): { version: string; url?: string; notes?: string } | null {
  const version = config.desktop.releaseVersion
  if (!version) return null
  if (channel !== 'stable') return null
  if (!parseVersion(version)) {
    logger.warn(
      { version },
      'DESKTOP_RELEASE_VERSION is not a version this fleet can compare; offering no update',
    )
    return null
  }
  // No configured URL: this server's own download page, when it can serve one. The releases are
  // in a private repository, so a GitHub link would 404 for every till operator.
  const url = config.desktop.releaseUrl || desktopDownloadPageUrl(version)
  return {
    version,
    ...(url ? { url } : {}),
    ...(config.desktop.releaseNotes ? { notes: config.desktop.releaseNotes } : {}),
  }
}

/**
 * Every origin this server legitimately answers on, as the audience of a token request.
 *
 * ⚠ **`new URL(request.url).origin` alone is wrong behind a proxy**, and that was a production
 * outage waiting to happen. The shell signs its assertion for the server URL its operator typed -
 * `https://lgrai.app/api/desktop/v1/token` - while the pod, behind the TLS-terminating ingress,
 * sees plain http and reconstructs `http://lgrai.app/...`. Exact compare, no match,
 * `bad_assertion` for every till. It went unnoticed only because no desktop is enrolled in
 * production yet; locally the same mismatch (`localhost:4000` through Vite's `changeOrigin: true`
 * proxy versus `127.0.0.1:4001`) made a freshly enrolled desktop fail with
 * `enrolled_but_token_failed:bad_assertion` and sit permanently "offline" on the Desktops page.
 *
 * What is accepted, and why each is safe - none of it comes from the assertion:
 *   1. the origin as this process sees it;
 *   2. the same origin with the scheme the proxy says the CLIENT used (`x-forwarded-proto`) - the
 *      host is deliberately NOT taken from a forwarded header, only the scheme;
 *   3. the configured canonical base (`OAUTH_BASE_URL`), which is also the origin the enrollment
 *      deep link advertises, so a till enrolled from a deep link matches by construction.
 */
export function acceptableTokenAudiences(request: Request, path = '/api/desktop/v1/token'): string[] {
  const out: string[] = []
  const add = (origin: string | undefined) => {
    if (!origin) return
    const a = origin.replace(/\/$/, '') + path
    if (!out.includes(a)) out.push(a)
  }

  let url: URL | undefined
  try {
    url = new URL(request.url)
  } catch {
    /* an unparseable request URL leaves only the configured base, which is the safe direction */
  }
  if (url) {
    add(url.origin)
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    if (proto === 'https' || proto === 'http') add(`${proto}://${url.host}`)
  }

  try {
    add(new URL(config.oauth.baseUrl).origin)
  } catch {
    /* a misconfigured base must not take the endpoint down */
  }
  return out
}

/**
 * #1287: the version this hub offers its tills now, and the minimum the manifest names (FR-14.29): what `/update`
 * serves. A rollout is of this version; an ask of another is refused (`not_offered`).
 */
export function offerNow(): TurnOffer | null {
  if (nodeRole() === 'master') {
    const cached = cachedRelease()
    return cached ? { version: cached.version, minVersion: cached.minVersion ?? config.desktop.minVersion ?? null } : null
  }
  const release = configuredRelease('stable')
  return release ? { version: release.version, minVersion: config.desktop.minVersion || null } : null
}

/** What the turn reads of this till and this server. */
function turnCtx(desktop: any): TurnCtx {
  return {
    offer: offerNow(),
    cloud: nodeRole() === 'global',
    serverOnTrial: () => serverOnTrial().catch(() => /* cannot say: on trial */ null),
    sells: signal => tillSellsHere(String(desktop.orgId), String(desktop._id), { signal }),
    // #1427 mend 1: the parts of the till's own yes, ended at its ask.
    takeBack: (orgId, deviceIds, name) => yesParts.takeBack(orgId, deviceIds, name),
  }
}

/** The tills told at once that the turn is free: on their row, for a socket on another pod, and here. */
export async function tellTills(orgId: string, desktopIds: string[] | undefined): Promise<void> {
  if (!desktopIds?.length) return
  const at = new Date()
  await markUpdateRequested(orgId, desktopIds, at)
  // `by: 'turn'` (mend 2): the turn is free, never an admin's request; an admin's that waits is kept (`markUpdateRequested`).
  for (const id of desktopIds) requestDesktopUpdate(id, at, 'turn')
}

let printerProofInstalled = false
/**
 * #1476: what a till's device answers through that till's own bridge, held in this process, proves the printer for
 * that till's turn (`provePrinterByDevice`), and the device tills that wait for it are told. Off the answer's path:
 * never awaited by it, and what fails is logged and tried again by a later answer. Once per process.
 *
 * Mend 1 (ruling 3): and outside the request whose command the device answered (`outsideRequest`). The answer comes in
 * that request's async context, so the proof's write was the request's: a read-only route (the device
 * page's `GET …/payment-names`, its status read) recorded a `DesktopRollout` write and warned "a read-only route
 * wrote". The proof is the hub's own, set going by the answer, not the route's.
 */
export function installPrinterProof(): void {
  if (printerProofInstalled) return
  printerProofInstalled = true
  onDesktopDeviceAnswered((deviceId, holder, method, result) => {
    if (!healthyAnswer(method, result)) return
    void outsideRequest(() => provePrinterByDevice(holder.orgId, holder.desktopId, deviceId)
      .then(told => tellTills(holder.orgId, told))
      .catch((e: unknown) => {
        if (e instanceof HomeElsewhereError) return
        logger.warn({ err: e, deviceId, desktopId: holder.desktopId }, 'The turn: a printer that answered could not be noted for its till; a later answer tries again')
      }))
  })
}
installPrinterProof()

/** A holder's word, taken; an org whose home is elsewhere takes none, and the shell says it again. */
async function takeWord(desktop: any, word: any, made?: WordMade): Promise<WordTaken> {
  try {
    // FR-20 B59: a word of a yes with no turn, by its question's name, before it is looked for among the turns.
    const taken = (await takeAloneWord(String(desktop.orgId), desktop, word)) ?? (await takeTurnWord(String(desktop.orgId), desktop, word, undefined, made))
    await tellTills(String(desktop.orgId), taken.notify)
    const { notify: _told, ...answer } = taken
    return answer
  } catch (e) {
    if (e instanceof HomeElsewhereError) return { step: word.step, turn: word.turn, ack: false, acted: false }
    throw e
  }
}

/** FR-20.128: a till's check after its update, taken: true once it is stored. An org whose home is elsewhere takes none. */
async function takeCheck(desktop: any, check: ReturnType<typeof normalizeUpdateCheck>): Promise<boolean> {
  if (!check) return false
  try {
    const taken = await takeUpdateCheck(String(desktop.orgId), desktop, check)
    await tellTills(String(desktop.orgId), taken.notify)
    return taken.received
  } catch (e) {
    if (e instanceof HomeElsewhereError) return false
    throw e
  }
}

/** FR-20.128, step 3: what a report says of an administrator's ask, and of a version it left. False: not kept here, said again. */
async function takeAsked(desktop: any, heard: ReturnType<typeof normalizeBackAskHeard>, report: any, about: { word: boolean; crashed: boolean }): Promise<boolean> {
  const orgId = String(desktop.orgId)
  try {
    if (heard) await takeBackAskHeard(orgId, desktop, heard)
    if (report?.appVersion) {
      const before = desktop.lastPresence?.report
      const numbered = Number.isInteger(report.seq) && Number.isInteger(before?.seq)
      const late = (!numbered || report.seq < before.seq) && Date.parse(report.clientTime) < new Date(before?.clientTime).getTime()
      // One that came late decides nothing: what it left is kept on the row, for the next report.
      if (!late) await tellTills(orgId, await noteLeft(orgId, desktop, { runs: report.appVersion, was: desktop.lastPresence?.leftVersion ?? desktop.appVersion, ...about }, offerNow()))
    }
    return true
  } catch (e) {
    if (e instanceof HomeElsewhereError) return false
    throw e
  }
}

// #1540: the turn given back, said on a device's bridge.
onGiveBack(takeWord)

const turnWordBody = t.Object({
  step: t.Union([t.Literal('installing'), t.Literal('started'), t.Literal('verdict'), t.Literal('give_back'), t.Literal('back_not_made')]),
  turn: t.String({ minLength: 1, maxLength: 64 }),
  version: t.Optional(t.String({ maxLength: 40 })),
  verdict: t.Optional(t.Union([t.Literal('passed'), t.Literal('failed'), t.Literal('back')])),
  reason: t.Optional(t.String({ maxLength: 64 })),
  printerAnswered: t.Optional(t.Boolean()),
  backTo: t.Optional(t.String({ maxLength: 40 })),
})
const windowBody = t.Object({ open: t.Boolean(), since: t.String({ maxLength: 40 }) })

export const desktopV1Controller = new Elysia({ prefix: '/desktop/v1' })
  .use(DesktopAuth)

  /**
   * Exchange a single-use code (or a reusable key) for a desktop identity.
   *
   * ⚠ The desktop sends only its PUBLIC key. The private half never leaves the machine's OS
   * keystore, which is what makes a copied config worthless (FR-14.20).
   */
  .post(
    '/enroll',
    async ({ body, status, headers }) => {
      try {
        return await enrollDesktop({ ...body, ip: clientIp(headers as any) })
      } catch (e) {
        return fail(status, e)
      }
    },
    {
      body: t.Object({
        code: t.Optional(t.String({ maxLength: 32 })),
        enrollmentKey: t.Optional(t.String({ maxLength: 128 })),
        installationId: t.String({ minLength: 8, maxLength: 128 }),
        machineId: t.String({ minLength: 8, maxLength: 128 }),
        name: t.String({ minLength: 1, maxLength: 120 }),
        os: t.Optional(
          t.Object({
            platform: t.Optional(t.String({ maxLength: 40 })),
            version: t.Optional(t.String({ maxLength: 60 })),
            arch: t.Optional(t.String({ maxLength: 20 })),
          }),
        ),
        hostname: t.Optional(t.String({ maxLength: 120 })),
        appVersion: t.Optional(t.String({ maxLength: 40 })),
        publicKey: t.String({ minLength: 40, maxLength: 200 }),
      }),
    },
  )

  /**
   * Mint a 15-minute access token from a signed client assertion.
   *
   * ⚠ The `aud` the assertion must carry is this URL. That is what stops an assertion minted for
   * one endpoint being replayed at another, so it is computed from the request rather than
   * hardcoded — a mismatch between the two would fail every legitimate desktop.
   */
  .post(
    '/token',
    async ({ body, status, request }) => {
      try {
        const audience = acceptableTokenAudiences(request)
        const { token, expiresAt, serverTime } = await issueDesktopToken(body.assertion, audience)
        return {
          accessToken: token,
          tokenType: 'Bearer',
          expiresIn: config.desktop.tokenTtlSec,
          expiresAt: expiresAt.toISOString(),
          // So a desktop with a wrong clock can correct `iat` on its next assertion.
          serverTime,
        }
      } catch (e) {
        return fail(status, e)
      }
    },
    { body: t.Object({ assertion: t.String({ minLength: 20, maxLength: 4096 }) }) },
  )

  /**
   * FR-14.28 — the update manifest, proxied by the hub.
   *
   * ⚠ **Proxied, not linked.** A shop whose firewall allows only the hub still updates, and an
   * operator can refuse a version to the whole fleet without unpublishing the release. A till
   * reaching a release CDN directly would make both impossible.
   *
   * ⚠ It carries NO signature of its own and is not a trust boundary. The desktop verifies the
   * Tauri updater signature against a key **pinned in its binary**, and then the platform
   * signature against roomler's pinned identity, before anything is executed (C13 §2). A
   * compromised hub can therefore withhold an update or offer an old one — which is why
   * `minVersion` travels with it — but it cannot make a desktop install an artifact.
   */
  .get(
    '/latest-release',
    async ({ desktop, query }: any) => {
      const channel = query?.channel === 'beta' ? 'beta' : 'stable'
      // FR-20.56: a master answers from the release it keeps, linked on its own LAN address.
      if (nodeRole() === 'master') {
        const cached = channel === 'stable' ? cachedRelease() : null
        const lan = currentLan().url
        return {
          minVersion: cached?.minVersion ?? config.desktop.minVersion ?? null,
          channel,
          release: cached ? { version: cached.version, ...(lan ? { url: `${lan}/api/desktop/download/${cached.version}` } : {}), ...(cached.notes ? { notes: cached.notes } : {}) } : null,
          serverTime: new Date().toISOString(),
        }
      }
      return {
        // The floor travels with every manifest so the Overview can raise its banner without a
        // second round trip, and so a desktop learns it even while its token still works.
        minVersion: config.desktop.minVersion || null,
        channel,
        // ⚠ `null`, not an empty manifest. "No update source is configured" and "you are up to
        // date" are different answers, and a client that cannot tell them apart will either
        // nag forever or never check again.
        release: await fetchLatestRelease(channel, desktop),
        serverTime: new Date().toISOString(),
      }
    },
  )

  /**
   * FR-14.28 — what the Tauri updater plugin downloads and installs, for one platform.
   *
   * ⚠ A sibling of `/latest-release`, not a replacement: that route says WHETHER a version exists
   * (every desktop, every platform, managed installs included); this one says WHAT to install,
   * in the plugin's own manifest shape, and only where a self-install is possible at all.
   *
   * ⚠ **204 means "nothing to install"**, which is how the plugin reads it — no configured version,
   * a platform the updater does not cover, or a release built before it carried a `.sig`. The
   * shell decides whether the version is newer (`is_upgrade`, its version comparator): one place
   * owns that rule, and it is the place that would act on a wrong answer.
   *
   * ⚠ Only the configured stable release (#93). An external feed's JSON says nothing about the
   * signature, so it cannot feed an installer.
   */
  .get(
    '/update',
    async ({ desktop, query, set, status }: any) => {
      // FR-20.56: a master serves its tills the release it keeps, from its own LAN address; the
      // signature is the release pipeline's, verified by each till against its pinned key.
      if (nodeRole() === 'master') {
        const cached = cachedRelease()
        const u = cached?.updater[query.platform]
        const lan = currentLan().url
        if (!cached || !u || !lan) {
          set.status = 204
          return ''
        }
        // #1287 (row 71): a shell from before the turn asks for no turn: this request gives it the turn when the turn
        // is free, and is answered "nothing to install" while another till holds it. A shell of the turn says so
        // (`turn=1`) and asks for its turn before it installs.
        if (query.turn !== '1') {
          const offer = offerNow()
          const verdict = offer
            ? await legacyManifestTurn(String(desktop.orgId), desktop, offer, query.current).catch((e: unknown) => {
              // An org whose home is elsewhere takes no turn here: nothing to install, as while another till holds it.
              if (e instanceof HomeElsewhereError) return 'withhold' as const
              throw e
            })
            : 'serve'
          if (verdict === 'withhold') {
            set.status = 204
            return ''
          }
        }
        return {
          version: cached.version,
          url: `${lan}/api/desktop/download/${cached.version}/${encodeURIComponent(u.file)}`,
          signature: u.signature,
          ...(cached.notes ? { notes: cached.notes } : {}),
        }
      }
      const release = configuredRelease('stable')
      if (!release) {
        set.status = 204
        return ''
      }
      // #1501: a shell from before the turn never asks, so a stopped rollout is told it here, as on an org's own server:
      // nothing to install. A record that cannot be read is no 204 (that shell drops its wait until its next check, hours
      // later): 503, a failed check to it, tried again. A shell of the turn (`turn=1`) is told at its ask.
      if (query.turn !== '1') {
        // The same while the org's home is another server, which orders its tills (#1287).
        const stop = await readStop(String(desktop.orgId), release.version)
        if (stop === 'stopped' || stop === 'elsewhere') {
          set.status = 204
          return ''
        }
        if (stop === 'unread') {
          set.headers['retry-after'] = String(BUSY_AGAIN_SEC)
          return status(503, { code: 'busy', message: 'The update could not be looked up just now. Try again.' })
        }
      }
      try {
        const manifest = await updaterManifest(release.version, query.platform)
        if (!manifest) {
          set.status = 204
          return ''
        }
        return { ...manifest, ...(release.notes ? { notes: release.notes } : {}) }
      } catch (e) {
        if (e instanceof DesktopDownloadError) {
          logger.warn({ version: release.version, platform: query.platform, code: e.code, err: e.message }, 'desktop updater manifest failed')
          return status(e.statusCode === 404 ? 502 : e.statusCode, { code: e.code })
        }
        throw e
      }
    },
    {
      query: t.Object({
        platform: t.String({ maxLength: 40 }),
        current: t.Optional(t.String({ maxLength: 40 })),
        // #1287: a shell of the turn says so; it asks for its turn on `POST /turn` before it installs.
        turn: t.Optional(t.String({ maxLength: 4 })),
      }),
    },
  )

  /**
   * The fiscal devices this desktop may bridge, with what it needs to open them (FR-14.26, C18).
   *
   * ## Why a route at all
   *
   * Enrollment hands the desktop `fiscalDeviceIds` — **ids and nothing else**. To open a serial
   * port the shell needs the port name, the baud rate, the device number it registers under and
   * the manufacturer. Without this it would have to be told its own hardware by hand on every
   * till, and an admin moving a printer from COM3 to COM4 on the Devices page would not reach it.
   *
   * ## What it deliberately does NOT return
   *
   * ⚠ Only devices that are **in this desktop's assignment**, **active**, and of
   * `connectionType: 'desktop'`. Not the org's other devices, not `tcp`/`serial` devices the
   * server opens, and not `browser` devices a cashier's tab owns. A desktop learning the whole
   * org's printer estate from its own credential is exactly the shape of leak this file exists
   * to avoid, and the narrow list also means `connectionParams` can be returned at all.
   *
   * ⚠ And it does not pretend to be the authority. The bridge's own registration re-checks the
   * assignment against the row (`refusalFor`), so a desktop that cached this list and kept
   * using it after being unassigned is refused at the socket. This is a convenience for opening
   * ports, not a grant.
   */
  .get('/fiscal-devices', async ({ desktop }: any) => {
    const ids = (desktop.fiscalDeviceIds ?? []).map(String)
    if (!ids.length) return { fiscalDevices: [], serverTime: new Date().toISOString() }

    const devices = await FiscalDevice.find({
      _id: { $in: ids },
      orgId: desktop.orgId,
      connectionType: 'desktop',
      isActive: true,
    })
      .select('deviceNumber name manufacturer connectionParams')
      .lean()

    return {
      fiscalDevices: devices
        // A device pinned to ANOTHER desktop is not this one's to open — leaving it in the list
        // would have the shell try, be refused at the socket, and retry for ever.
        .filter((d: any) => {
          const pinned = d.connectionParams?.bridgeDesktopId
          return !pinned || String(pinned) === String(desktop._id)
        })
        .map((d: any) => ({
          id: String(d._id),
          deviceNumber: d.deviceNumber,
          name: d.name,
          manufacturer: d.manufacturer,
          port: d.connectionParams?.port ?? null,
          baudRate: d.connectionParams?.baudRate ?? 115200,
        })),
      serverTime: new Date().toISOString(),
    }
  })

  /**
   * Report version, OS, capabilities and visible serial ports (FR-14.21), and answer with what an
   * admin has assigned to this desktop now.
   *
   * ⚠ #328: the shell learned its start path only at enrollment, so an admin's later assignment
   * (`PUT /org/:orgId/desktops/:id {startPath}`) never reached a running till, and a desktop
   * enrolled with a one-time code (which carries none) always opened `/`. The shell reports itself
   * after every reconnect, so this is where it catches up. An older shell ignores the field.
   *
   * lgr#999: and what an update owes the admin (`updateRecovery`: a crash-looping update rolled
   * back, a crash loop nothing on the machine could undo, an update installed without its way back).
   * The shell keeps sending it until the answer says `updateRecovery: 'received'`; a hub from before
   * #999 drops the field and never says so, so nothing is lost across that version skew.
   */
  .put(
    '/self',
    async ({ body, desktop, headers, set, status }: any) => {
      const { window, turn: word, updateCheck, updateTrial, wayBackAsk, ...report } = body
      const { recoveryReceived, older, lost } = await reportSelf(desktop, { ...report, ip: clientIp(headers) })
      if (lost) {
        // #1286: its row taken by other processes every time, so nothing was kept: never answered as an older report.
        set.headers['retry-after'] = '10'
        return status(503, { code: 'report_not_kept', message: 'The report could not be kept just now. Send it again.' })
      }
      // #1286: whether the till's window is open, and since when, kept by its own moment (row 93) whatever the
      // report's own order: a report says it as it stood when the report was made.
      if (window) await takeWindowWord(String(desktop.orgId), String(desktop._id), window)
      // #1488: a crash loop of the version offered stops its rollout. Before the version's report below, which would
      // pass a till that holds a legacy turn; and not acknowledged until the rollout has it, so the till says it again.
      const crash = normalizeUpdateRecovery(report.updateRecovery)
      const crashTaken = await takeCrashReport(String(desktop.orgId), desktop, crash, offerNow())
      await tellTills(String(desktop.orgId), crashTaken.notify)
      const crashedHere = saysCrashLoop(crash) && sameVersion(crash?.version, report.appVersion)
      // #1287: the version it names, installed by a shell from before the turn that holds it (row 71); FR-20.128: held
      // while it says that its check is under way.
      if (!older && report.appVersion && !crashedHere) {
        await noteReportedVersion(String(desktop.orgId), String(desktop._id), report.appVersion, Date.now(), saysChecking(updateTrial, report.appVersion)).catch((e: unknown) => {
          if (!(e instanceof HomeElsewhereError)) throw e
        })
      }
      // #1287: the holder's word of its turn, whatever the report's own order: it names its turn (row 90). #1724: which way
      // back of that turn a `back_not_made` answers, its report says, by its number and the till's clock.
      const turnTaken = word ? await takeWord(desktop, word, { seq: report.seq, clientTime: report.clientTime, skewMs: desktop.lastPresence?.clockSkewMs }) : null
      // FR-20.128: a way back to a shell that says no word of its turn ends by its report of the version it runs. Whether
      // the report is late, it judges itself: this route's own escape takes a late one once the till was away for 30 s.
      if (!word && report.appVersion) {
        const said = { runs: report.appVersion, seq: report.seq, clientTime: report.clientTime, before: desktop.lastPresence?.report }
        const told = await noteWentBack(String(desktop.orgId), desktop, said).catch((e: unknown) => {
          if (e instanceof HomeElsewhereError) return []
          throw e
        })
        await tellTills(String(desktop.orgId), told)
      }
      // FR-20.128: its check after the update, after the word of the same report (`started`, the verdict). ⚠ Not of an
      // older report (row 93): a copy that came late would take the place of a later check. The shell says it again.
      const check = older ? null : normalizeUpdateCheck(updateCheck)
      const checkTaken = await takeCheck(desktop, check)
      // Step 3: its answer to an administrator's ask, then what a report of another version says of the one it left.
      const heard = normalizeBackAskHeard(wayBackAsk)
      const heardTaken = await takeAsked(desktop, heard, older ? null : report, { word: !!word, crashed: saysCrashLoop(crash) && sameVersion(crash?.version, desktop.appVersion) })
      return {
        ok: true,
        // Row 93: an older report, delayed on its way, is acknowledged and not acted on.
        ...(older ? { older: true } : {}),
        serverTime: new Date().toISOString(),
        assignment: {
          fiscalDeviceIds: (desktop.fiscalDeviceIds ?? []).map(String),
          startPath: desktop.startPath ?? '',
        },
        ...(recoveryReceived && crashTaken.taken ? { updateRecovery: 'received' } : {}),
        ...(turnTaken ? { turn: turnTaken } : {}),
        ...(heard && heardTaken ? { wayBackAsk: 'received', wayBackAskId: heard.id } : {}),
        ...(check && checkTaken ? { updateCheck: 'received', updateCheckId: check.id } : {}),
      }
    },
    {
      body: t.Object({
        appVersion: t.Optional(t.String({ maxLength: 40 })),
        hostname: t.Optional(t.String({ maxLength: 120 })),
        os: t.Optional(
          t.Object({
            platform: t.Optional(t.String({ maxLength: 40 })),
            version: t.Optional(t.String({ maxLength: 60 })),
            arch: t.Optional(t.String({ maxLength: 20 })),
          }),
        ),
        capabilities: t.Optional(
          t.Object({
            fiscalBridge: t.Optional(t.Boolean()),
            serialPorts: t.Optional(t.Array(t.String({ maxLength: 60 }), { maxItems: 32 })),
          }),
        ),
        clientTime: t.Optional(t.String({ maxLength: 40 })),
        // #1286, row 93: the number the shell counts its reports with, kept across its starts ("The turn").
        seq: t.Optional(t.Integer({ minimum: 0 })),
        // #1286, row 40: whether the till's window is open, and since when by the till's clock.
        window: t.Optional(windowBody),
        // #1287: the holder's word of its turn (`installing`, `started`, the verdict, the turn given back).
        turn: t.Optional(turnWordBody),
        // #1287: since when a fetched version waits for a free moment (null: nothing waits).
        updateWait: t.Optional(t.Nullable(t.Object({ version: t.String({ maxLength: 40 }), since: t.String({ maxLength: 40 }), busySecs: t.Optional(t.Integer({ minimum: 0, maximum: 3600 })), startInstall: t.Optional(t.Boolean()) }))),
        // FR-20.128: the check after an update, read by `normalizeUpdateCheck`. ⚠ Any shape: a word this hub does not know
        // must never refuse the report that carries it.
        updateCheck: t.Optional(t.Unknown()),
        // FR-20.128: that check is under way, or null; any shape too (`saysChecking`).
        updateTrial: t.Optional(t.Unknown()),
        // FR-20.128: the version kept to go back to, or null; and the shell's answer to an administrator's ask, any shape.
        wayBackTo: t.Optional(t.Nullable(t.String({ maxLength: 40 }))),
        wayBackAsk: t.Optional(t.Unknown()),
        // lgr#999 — loose on purpose: a value this hub does not understand is left unstored by
        // `normalizeUpdateRecovery` rather than refused here, which would refuse the whole report.
        updateRecovery: t.Optional(
          t.Object({
            kind: t.Optional(t.String({ maxLength: 64 })),
            version: t.Optional(t.String({ maxLength: 64 })),
            fallback: t.Optional(t.String({ maxLength: 64 })),
            failedStarts: t.Optional(t.Number()),
            reason: t.Optional(t.String({ maxLength: 64 })),
            at: t.Optional(t.Number()),
          }),
        ),
      }),
    },
  )

  /**
   * #1287, "The turn": the till's two questions (`docs/architecture/updates-without-a-gap.md`, "When a till installs").
   *
   * - `ask`: the version is fetched and verified, and the till is free. Yes names the turn; no says why, and when to
   *   ask again (or at once on `desktop:update`). `no_turn`: this hub gives no turn to this shell (the cloud, a shell
   *   that cannot install at its start): it installs under the rules as built. Never while the rollout is stopped (#1501).
   * - `confirm`: after the notice's 10 seconds. Yes refuses the till's printing from now until `started`, or until the
   *   turn comes back; no ends the turn with nothing installed.
   *
   * Each carries the till's window (row 40), taken before the answer. The holder's words go on `PUT /self` (`turn`).
   */
  .post(
    '/turn',
    async ({ body, desktop, desktopArrived }: any) => {
      // #1425 (item 1): the second question's one deadline runs from the request's arrival, the window's word included;
      // #1427 mend 1: noted by the desktop's guard before its token's check (`desktop-auth.service.ts`).
      const arrived: number = desktopArrived ?? performance.now()
      const orgId = String(desktop.orgId)
      if (body.window) {
        const word = takeWindowWord(orgId, String(desktop._id), body.window)
        if (body.step === 'confirm') await within(word, () => CONFIRM_ANSWER_MS - (performance.now() - arrived)).catch((e: unknown) => {
          // Past the deadline: the confirm below answers `busy` at once.
          if (!(e instanceof TurnDeadlineError)) throw e
        })
        else await word
      }
      const ctx = turnCtx(desktop)
      try {
        const answer = body.step === 'confirm' && body.question
          // FR-20 B59: a till that somebody else installs takes no turn: its question names itself.
          ? await confirmAlone(orgId, desktop, { question: body.question, version: body.version, seq: body.seq }, { ...ctx, parts: yesParts, arrived })
          : body.step === 'confirm'
          ? await confirmTurn(orgId, desktop, { turn: body.turn ?? '', version: body.version, seq: body.seq }, { ...ctx, parts: yesParts, arrived })
          : body.back
            // FR-20.128: never answered as an install's ask is (`runs_version`, `not_offered`, `no_turn`): a shell reads those as a hub from before this.
            ? await askBackTurn(orgId, desktop, { version: body.version, runs: body.runs, seq: body.seq, back: body.back }, ctx)
            : await askTurn(orgId, desktop, { version: body.version, wayBack: body.wayBack, atStart: body.atStart, startInstall: body.startInstall, runs: body.runs, seq: body.seq }, ctx)
        return { ...answer, serverTime: new Date().toISOString() }
      } catch (e) {
        // Only the org's home gives a turn: a server it has moved away from, or frozen for a move, gives none.
        if (e instanceof HomeElsewhereError) return { answer: 'no', reason: 'home_elsewhere', retryAfterSec: 60, serverTime: new Date().toISOString() }
        throw e
      }
    },
    {
      body: t.Object({
        step: t.Union([t.Literal('ask'), t.Literal('confirm')]),
        version: t.String({ minLength: 1, maxLength: 40 }),
        turn: t.Optional(t.String({ maxLength: 64 })),
        // FR-20 B59: the second question of a till with no turn, by its own name (a UUID the shell draws).
        question: t.Optional(t.String({ minLength: 16, maxLength: 64 })),
        wayBack: t.Optional(t.Boolean()),
        atStart: t.Optional(t.Boolean()),
        startInstall: t.Optional(t.Boolean()),
        // #1427 mend 1: the version the shell runs now; `runs_version` is answered only when it equals `version`.
        runs: t.Optional(t.String({ maxLength: 40 })),
        // #1540: the question's number, of the reports' own counter.
        seq: t.Optional(t.Integer({ minimum: 0 })),
        window: t.Optional(windowBody),
        // FR-20.128: a turn to go BACK in, from `version`, which it runs.
        back: t.Optional(t.Object({ id: t.String({ minLength: 1, maxLength: 64 }), by: t.Union([t.Literal('person'), t.Literal('admin'), t.Literal('check')]), to: t.String({ minLength: 1, maxLength: 40 }) })),
      }),
    },
  )

  /**
   * An ephemeral desktop unregistering itself on a clean shutdown (FR-14.19).
   *
   * ⚠ Only ephemeral desktops may do this. A permanent till must not be able to delete its own
   * registration — revoking is an admin's decision, and the row is the audit trail.
   */
  .delete('/self', async ({ desktop, status }: any) => {
    if (!desktop.ephemeral) {
      return status(403, {
        code: 'not_ephemeral',
        message: 'Only an ephemeral desktop can unregister itself. Ask an administrator to revoke it.',
      })
    }
    await Desktop.deleteOne({ _id: desktop._id })
    createAuditEntry({
      orgId: String(desktop.orgId),
      userId: String(desktop._id), // no user in this flow; the desktop is the actor
      action: 'delete',
      module: 'admin',
      entityType: 'desktop',
      entityId: String(desktop._id),
      entityName: desktop.name,
      changes: [{ field: 'status', oldValue: 'active', newValue: 'self-unregistered' }],
    })
    return { ok: true }
  })
