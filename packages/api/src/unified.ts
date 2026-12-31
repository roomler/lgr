import { Elysia } from 'elysia'
import { corsPlugin } from './cors.js'
import { isolationHeaders } from './isolation-headers.js'
import { boundBodies, boundedSockets } from './lib/request-bodies.js'
import { requestLog } from './lib/request-log.js'
import { config, nodeRole } from 'config'
import { connectDB } from 'db/connection'
import { initServiceContext } from 'services/context'
import { createMongoRepositories } from 'dal-mongo'
import { logger } from 'services/logger'
import { TEST_IDP_KEYS_ENV, TEST_KEYS_BUILD, TEST_LICENCE_KEYS_ENV, testTrustKeys } from 'services/biz/crypto/test-keys'
import { TEST_SUPTO_DECLARED_ENV, declaredSuptoVersions } from 'services/biz/node/supto-declared'

// The whole API route table lives in `api.ts` so tests can mount it — see the header there.
import { createApiApp } from './api.js'
// S-11: who is served the API docs is decided there, so a test can mount it.
import { apiDocs, apiDocsServed } from './api-docs.js'
// Same reason for the SPA serving: `spa-fallback.flow.test.ts` drives it with the real plugins.
import { oneSpaShell, spaErrorHandler, uiStaticPlugin, webBuildId } from './spa-fallback.js'

// WebSocket
import { setupWebSocket } from './websocket/ws.server.js'
import { closeAllBridges, setupFiscalBridgeWS } from './websocket/fiscal-bridge.js'
import { setFiscalForwarding } from 'fiscal/fiscal-route'
import { forwardHttp } from './tunnel/forward.js'
import { FISCAL_HOP, verifyHop } from './tunnel/hop.js'
import { podAddr } from './tunnel/pod.js'
import { clientIp } from './auth/client-ip.js'
import { setupDesktopWS } from './websocket/desktop.js'
import { setupUplinkWS } from './websocket/uplink.js'

// The master's front, control socket and stop (FR-20.16, FR-20.23)
import { frontRefusal } from './front/front-guard.js'
import { tunnelRouter } from './tunnel/router.js'
import { startControlSocket, type ControlHandlers } from './front/control-socket.js'
import { fiscalAnswer, gracefulStop, isStopping } from './front/graceful-stop.js'
import { countHandlers } from './front/handlers-in-flight.js'
import { atWork } from './front/at-work.js'
import { databaseAnswers, isStandby, markedStep, serve, standbyPhase, standbyRefusal, standbyStatus, startAs, startingHandlers } from './front/standby.js'

// B51: an API the supervisor starts beside the one that serves, on the same database, stands by until it is told to
// serve, and writes nothing the version before cannot live with (`front/standby.ts`). Every `standby` below is a part
// of the start it leaves out. With no word (every start but that one) the start is as it always was.
const started = startAs(process.env)
const standby = started.mode === 'standby'
if (started.unknown) logger.error({ said: started.unknown }, 'LGR_API_MODE says what this version does not know: it stands by, and serves nothing until it is told to')

// B52: a standby's control socket answers from here on, so the supervisor sees its marked steps run and can stop it.
const early = standby && config.front.controlSocket && config.front.secret ? startingHandlers(() => process.exit(0)) : null
const earlyControl = early ? startControlSocket(config.front.controlSocket!, config.front.secret!, early) : null

// --- Connect to MongoDB once ---
// B51: a standby builds no index and no collection: the version that serves reads them (a unique index binds it too).
await connectDB({ readOnly: standby })
logger.info(standby ? 'Connected to MongoDB as a standby: no index or collection is built' : 'Connected to MongoDB')

// --- Versioned migrations (FR-20.19), before anything reads the data ---
// A failure stops the start: serving a half-migrated database is worse than not serving. On a master
// (#980) a contract step is the exception: held while its update is watched, until the supervisor
// releases it, and one that fails waits.
if (config.migrations.auto) {
  const { mongoose } = await import('db/connection')
  const { migrateAtStart } = await import('migrations/start')
  const { homeScope } = await import('db/home/home')
  await migrateAtStart({
    db: mongoose.connection.db!,
    // FR-20.5: a migration runs for the orgs whose home is here; a master's orgs migrate on the master.
    scope: homeScope,
    log: (m, extra) => logger.info(extra ?? {}, m),
    warn: (m, extra) => logger.error(extra ?? {}, m),
    // A master's supervisor says whether to hold, and which versions failed (`config.rs#update_env`);
    // nothing anywhere else.
    env: process.env,
    // B51: only the steps marked as safe beside the version that serves; what waits for a restart is said.
    standby,
    // B52: its status says `steps` while one of them runs, and only then.
    markedStep,
    // B51 (left by B46, FR-20.123): once the supervisor releases what this start held, the version is settled, and the
    // unique indexes that waited for it are built.
    afterRelease: async () => (await import('db/indexes/verify')).verifyIndexes({ settled: true }),
  })
}

const repos = await createMongoRepositories({ backend: 'mongo' })
initServiceContext(repos)

// Register cross-module event handlers
import { registerEventHandlers } from 'services/events/handlers'
registerEventHandlers()

// FR-20.51 (P3-7): a master whose database went back in time locks its legal series BEFORE it serves.
// B51: not a standby, whose serve makes them before its word. Each check may lock a series, a write, and the version
// that serves makes them each minute.
async function legalSeriesChecks(): Promise<void> {
  if (config.node.role !== 'master') return
  const { journalHwmTick, lanCloneTick } = await import('services/biz/home/series-lock.service')
  await journalHwmTick().catch(e => logger.error({ err: e?.message ?? String(e) }, 'Series lock: the journal\'s high-water mark could not be checked'))
  // The legal counters against their own mark, beside the database and on the backup drive (#549):
  // what catches a restore on a master that captures nothing. It never throws, and the drive is
  // bounded (10 s): a backup share that does not answer never holds the start.
  await (await import('services/biz/home/legal-mark.service')).legalMarkTick()
  // A clone the supervisor saw on the shop's network before this start (AC 50).
  await lanCloneTick().catch(e => logger.error({ err: e?.message ?? String(e) }, 'Series lock: the clone record could not be read'))
}
if (!standby) await legalSeriesChecks()

/**
 * Where the built SPA is (FR-24.21: one, `packages/web`). From the repository: `packages/web/dist`,
 * beside this package (the server runs in `packages/api`). A server package sets
 * `LGR_UI_ROOT` to its `ui/` directory, which holds it as `ui/web` (FR-20 P0b-9, FR-24.24).
 */
const uiRoot = process.env.LGR_UI_ROOT?.replace(/[\\/]+$/, '')
const webDir = uiRoot ? `${uiRoot}/web` : '../web/dist'
const webHtml = await Bun.file(`${webDir}/index.html`).text().catch(() => undefined)
// The analytics tag goes on lgrai.app's portal pages only (FR-20 AC 66, FR-24.18).
const oneSpa = webHtml ? oneSpaShell(webHtml, nodeRole()) : null
const buildId = webBuildId(webHtml)
if (oneSpa) logger.info({ buildId }, 'Serving the web app (FR-24)')
else logger.info(`${webDir}/index.html not found: no web app is served`)

const app = new Elysia()
  // #1283: around everything below but the bounds of a body, its hooks and its refusals too: the graceful stop waits for
  // what runs here. A request that still waits to be let in is in Bun's `pendingRequests`, which it waits for as well.
  .wrap(countHandlers)
  // What a request may send, its size and what it takes once parsed: before every hook, parser and route below.
  .use(boundBodies)
  // #785: a line per request (method, route pattern, status, ms) with LGR_LOG_REQUESTS=1; off, no hook at all.
  // First, so its clock starts before the other request hooks.
  .use(requestLog())
  // FR-20.72–20.74 (P3-4b): an org's address, `<label>.lgrai.app`, is its server's: tunnelled before
  // anything of lgrai.app's own app, headers or cookies runs. Global only; nothing for other hosts.
  .onRequest(tunnelRouter())
  // FR-20.16: behind the master's supervisor, before routing and for WebSocket upgrades too. Off
  // where no front secret is set; its master-only refusals hold on every master.
  .onRequest(async ({ request }) => {
    const refusal = await frontRefusal(request)
    if (refusal) return refusal
  })
  // B51: a standby answers the supervisor's proof only (the health page, the web app's first page), never a write,
  // another read or a socket: no fiscal bridge reaches it. Nothing for an API that serves.
  .onRequest(({ request }) => standbyRefusal(request))
  .use(isolationHeaders()) // FR-20.72: CORP same-origin + Origin-Agent-Cluster on every response
  .use(corsPlugin()) // S-07: an allow-list, not every origin a caller names
  // 422 / SPA shell / 404 / 500. The shell's status needs care: see spa-fallback.ts.
  .onError(spaErrorHandler(oneSpa))
  // FR-24.14: the one SPA's build on every answer, so an open tab sees a deploy happened.
  .onRequest(({ set }) => { if (buildId) set.headers['x-lgr-build'] = buildId })
  // API docs (S-11): on lgrai.app only, since the page loads its viewer from a CDN and a master serves
  // no third-party script (FR-20 AC 66); and in production only when `SWAGGER_ENABLED` asks. See api-docs.ts.
  .use(apiDocs())

  // All routes under /api — the table itself is in `api.ts`
  .use(createApiApp())

// FR-24.50/24.51: a till request for a printer another pod holds is forwarded there, as a fiscal hop.
setFiscalForwarding({
  forward: (to, request, client) => forwardHttp(to, request, client, { hopLabel: FISCAL_HOP }),
  isHop: request => !!verifyHop(request, Date.now(), FISCAL_HOP),
  clientIp: request =>
    verifyHop(request, Date.now(), FISCAL_HOP)?.clientIp ?? clientIp(Object.fromEntries(request.headers as any)) ?? null,
  self: podAddr,
})

// WebSocket
setupWebSocket(app as any)
setupFiscalBridgeWS(app as any)
setupDesktopWS(app as any)
// FR-20.52 (P2-2a): a registered master's uplink. Global only: a master registers nowhere.
if (nodeRole() === 'global') setupUplinkWS(app as any)

// FR-24.10: the SPA's files live under `/ui/` (its asset directory). The till's pages are its routes,
// and `/pos/*` answers 302 (`lib/pos-redirect.ts`).
if (oneSpa) {
  try {
    // ⚠ Awaited. The plugin is async, and unawaited it registers its routes after `listen`:
    // for the first ~180 ms every asset answered 404 while `/api/health` already said ready, so
    // a page loaded during a rollout came up blank (measured on the server package, P0b-9).
    app.use(await uiStaticPlugin({ assets: `${webDir}/ui`, prefix: '/ui' }))
  } catch {
    logger.info('Static plugin failed for the web app')
  }
}

// The SPA's shell is served by the onError NOT_FOUND handler above, for every path that is not
// the API and does not look like a file (FR-24.21: one shell; `/pos/*` answers 302).

// SUPTO mode banner
if (config.supto.mode === 'production') {
  logger.info('SUPTO mode: PRODUCTION — data immutability enforced, fiscal receipts required')
}

/** Whom the API before left waiting: `fiscal-server-holds.ts#devicesOfTheGoneAreLost`. A master's alone. */
async function devicesOfTheGoneAreLost(): Promise<void> {
  if (config.node.role === 'master') await (await import('./websocket/fiscal-server-holds.js')).devicesOfTheGoneAreLost()
}
// FR-20.136: before the port opens, so that no bridge claims a row meanwhile. A standby does it in its serve, before its word.
if (!standby) await devicesOfTheGoneAreLost()

// #1642: for this process alone. Elysia shares its port by default: a second server on it then starts without an error, and each
// gets a part of the requests, on Linux and Windows alike. A port that is taken ends this start instead.
app.listen({ hostname: config.host, port: config.port, reusePort: false, websocket: boundedSockets })

logger.info(`LGR Unified running at http://${config.host}:${config.port}`)
if (apiDocsServed()) logger.info(`Swagger docs at http://${config.host}:${config.port}/swagger`)
else if (nodeRole() === 'global') logger.info('API docs are not served (S-11): SWAGGER_ENABLED=true serves them in production')
if (nodeRole() === 'master' && !config.front.secret) {
  logger.warn('A master with no front secret: nothing stands between this listener and the network (FR-20.16)')
}
// FR-20 plan F.4.4: a test build trusts keys named at run time, and says so at every start.
if (TEST_KEYS_BUILD) {
  const licence = testTrustKeys(process.env[TEST_LICENCE_KEYS_ENV]).length
  const idp = testTrustKeys(process.env[TEST_IDP_KEYS_ENV]).length
  const supto = process.env[TEST_SUPTO_DECLARED_ENV]?.trim() ? ` Its update offers count SUPTO version(s) ${declaredSuptoVersions().join(', ')} as declared.` : ''
  logger.warn(`A TEST build (config/src/build-kind.json): it trusts ${licence} licence and ${idp} identity key(s) named at run time.${supto} It must never serve a real org.`)
} else if (process.env[TEST_LICENCE_KEYS_ENV] || process.env[TEST_IDP_KEYS_ENV] || process.env[TEST_SUPTO_DECLARED_ENV]) {
  logger.warn(`${TEST_LICENCE_KEYS_ENV}, ${TEST_IDP_KEYS_ENV} and ${TEST_SUPTO_DECLARED_ENV} are ignored: this is not a test build`)
}

// ── The graceful stop and the control socket (FR-20.23, FR-20.16) ─────────────────────────
const stopDeps = {
  server: app.server,
  waitMs: config.stop.waitMs,
  closeControl: undefined as undefined | (() => void),
  // FR-24.44: once nothing fiscal is in flight, tills reconnect elsewhere at once.
  closeBridges: () => closeAllBridges(1012),
  disconnect: async () => {
    // FR-20.54: what this pod counted of the masters' traffic, written before it goes.
    if (nodeRole() === 'global') {
      await (await import('services/biz/node/node-traffic')).flushTraffic()
        .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'Node traffic: not written before the stop'))
    }
    return (await import('db/connection')).mongoose.disconnect()
  },
}
const stopNow = (reason: string) => { void gracefulStop(reason, stopDeps) }

if (config.front.controlSocket && config.front.secret) {
  // #1736: on a clock no correction of the machine's moves. The update's watch confirms a version by these seconds, and
  // one whose clock was set back never got there: a good version failed, for good.
  const startedAt = performance.now()
  // B51: what a standby's check of itself reads of the migrations: what its run would do now, read only.
  const migrationsNow = async () => (await import('migrations/start')).besideNow({ db: mongoose.connection.db!, env: process.env })
  /**
   * The control socket's asks that write (a backup, the mirror's resends, the release of the held contract steps) or
   * hand out what this API captured. B51: a standby gives none of them (404): it writes nothing, and captures nothing.
   * The handlers are read at each ask, so the serve (B51 step 3) adds them with `Object.assign(handlers, serving)`.
   */
  const { pauseSchedulers, resumeSchedulers } = await import('services/scheduler/registry')
  const serving: Pick<ControlHandlers, 'replication' | 'migrations' | 'backup' | 'updateRoom' | 'drain' | 'moves'> = {
    // FR-20.64: the mirror's pages, for the supervisor to send on the bulk socket (P3-2b).
    replication: {
      status: async () => (await import('services/biz/replication/control')).replicationStatus(),
      page: async body => {
        const c = await import('services/biz/replication/control')
        return c.pageFor(c.readPageAsk(body))
      },
      resend: async text => {
        const c = await import('services/biz/replication/control')
        return c.resendFor(c.readResendAsk(text))
      },
      // FR-20.69 (P3-3): a chunk of a file global's mirror asked for.
      blob: async body => {
        const b = await import('services/biz/replication/blob-source')
        return b.blobFor(b.readBlobAsk(body))
      },
    },
    // #980: what a watched update held of the migrations, released by the supervisor once it is confirmed.
    migrations: { release: async () => ({ ...(await import('migrations/start')).releaseHeld() }) },
    // FR-20.20: what the update helper asks for before it switches versions.
    // FR-20.150: or a person, whose backup an update waits for.
    backup: async byHand => {
      const { backupBeforeUpdate, backupByHand } = await import('services/biz/backup/pre-update-backup.service')
      const result = await (byHand ? backupByHand() : backupBeforeUpdate())
      logger.info({ ok: result.ok, runs: result.runs.map(r => `${r.slug ?? r.orgId}:${r.status}`) }, 'Backup before an update')
      return { ...result }
    },
    // #1799: and before it downloads the version, whether there is room for both.
    updateRoom: async version => {
      const { roomForUpdate } = await import('services/biz/backup/pre-update-backup.service')
      const room = await roomForUpdate(version)
      if (!room.ok) logger.warn({ reason: room.reason }, 'No room for an update')
      return { ...room }
    },
    // #1283 (FR-20 B52): a handover's drain pauses the schedulers. A master's alone: global has no supervisor to ask.
    ...(nodeRole() === 'master' ? {
      drain: {
        begin: () => ({ paused: true, leaseMs: pauseSchedulers() }),
        end: () => ({ paused: false, begun: resumeSchedulers() }),
      },
      // FR-20.152: the helper marks no way back that a person took back, or whose hour is over.
      takeUpWayBack: async (ask: string) => (await import('services/biz/node/way-back-ask.service')).takeUpWayBack(ask),
      cloudAsk: async (frame: unknown) => (await import('services/biz/node/way-back-ask.service')).cloudAsk(frame),
      // FR-20.127: no handover while a move is in work, by the move's own record.
      moves: async () => ({ inWork: await (await import('services/biz/move/moves-in-work')).movesInWork() }),
    } : {}),
  }
  // B52: over the standby's first ones, in the object its control socket reads.
  const handlers: ControlHandlers = Object.assign(early ?? {}, {
    status: async () => {
      const { schedulerHealth } = await import('services/scheduler/registry')
      const { fiscalInFlight } = await import('fiscal/in-flight')
      const { clockTrusted, lastClockVerification } = await import('fiscal/clock')
      const { openTillSessions, tillTurnForGate } = await import('services/biz/desktop/till-turn-gate.service')
      // What the updater defers on (FR-20.20): a till mid-session, a receipt mid-print.
      const posOpen = await openTillSessions().catch(() => null)
      // B44: the background tasks this process runs, the count the drain reads, and how long each has run.
      const taskSecs = (await import('services/background/task.store')).taskStore.runningSecs()
      return {
        ok: !isStopping(),
        stopping: isStopping(),
        pid: process.pid,
        role: nodeRole(),
        uptimeSecs: Math.round((performance.now() - startedAt) / 1000),
        fiscalInFlight: fiscalInFlight(),
        posOpen,
        // B47 (FR-20.126): the desktop app each till registered here runs, which the gate holds a release's
        // fifth line against; null when it cannot be read, which the gate reads as a till that may be below it.
        desktopApps: await (await import('services/biz/node/desktop-apps')).desktopAppsHere().catch(() => /* read as a till below the line */ null),
        // B56 (#1287, row 84): whether a till holds its turn, and once its install has begun, since when; every yes the
        // rollouts keep counts, one with no turn among them. Null when it cannot be read: the gate stays shut, as busy.
        tillTurn: await tillTurnForGate().catch(() => /* cannot say: shut */ null),
        // B47: after a way back, the steps of the version gone back from that changed what data means.
        misread: await (await import('services/biz/node/misread-steps')).stepsMisread().catch(() => /* nothing listed: the status is not withheld for it */ null),
        // FR-20.152: the way back a person asked on this server's page, until the update helper has taken it. Not on a standby, which
        // writes nothing: the end of an ask, and what came of one, are written as this is read.
        wayBackAsk: isStandby() ? null : await (await import('services/biz/node/way-back-ask.service')).wayBackWord().catch(() => /* said at the next look: it stands in the database */ null),
        // FR-20.153: and the settle asked from lgrai.app, under a word of its own.
        settleAsk: isStandby() ? null : await (await import('services/biz/node/way-back-ask.service')).settleWord().catch(() => /* said at the next look: it stands in the database */ null),
        backgroundTasks: taskSecs.length,
        backgroundTaskSecs: taskSecs,
        // FR-20.150: for how long each backup at work has run, a restore among them: an update waits for it before it begins.
        backupsInWorkSecs: (await import('services/biz/backup/backups-in-work')).backupsInWorkSecs(),
        pendingRequests: app.server?.pendingRequests ?? 0,
        pendingWebSockets: app.server?.pendingWebSockets ?? 0,
        schedulers: schedulerHealth(),
        // FR-29.17: the journal entries still owed and failed here, counts only.
        postings: await (await import('services/biz/postings/posting.service')).postingHealth().catch((e: unknown) => {
          logger.warn({ err: e }, 'The status could not count the owed postings')
          return null
        }),
        // FR-29.21: audit writes that failed in this process.
        audit: (await import('services/biz/audit-log.service')).auditHealth(),
        // FR-29.24: the declared indexes that did not build, guard indexes flagged.
        indexes: (await import('db/indexes/verify')).lastIndexReport(),
        // #994: the last nightly check of the invoices' stored running numbers in this process, the mismatches only.
        invoiceNumbers: (await import('services/biz/invoice-number-check.service')).lastInvoiceNumberCheck(),
        // #980: the contract steps a watched update holds, and when they ran after its confirmation.
        migrations: (await import('migrations/start')).startMigrationsHealth(),
        // FR-20.22: what the status page shows. Unknown is never drift 0.
        clock: (() => {
          const trust = clockTrusted()
          return { trusted: trust.ok, reason: trust.ok ? undefined : trust.reason, last: lastClockVerification() ?? null }
        })(),
        // FR-20.98–20.101 (P3-8): the last backup, the orgs fenced here, what waits for the internet.
        ...((await (await import('services/biz/node/master-health')).masterHealth().catch(() => null)) ?? {}),
        // B51: a standby's word, since when, its version and its check of itself, which the supervisor reads before it
        // tells it to serve. Only on a standby: an API that serves, one told to serve included, says what it said before.
        // B51 mend 1: and each declared index its serve would build, which has no bound there: none, or a restart.
        ...(isStandby() ? { standby: await standbyStatus({ migrations: migrationsNow, indexes: async () => (await import('db/indexes/verify')).missingDeclaredIndexes() }) } : {}),
      }
    },
    // B44: the supervisor's ask each second while the API stops: the count in memory, nothing else.
    fiscal: fiscalAnswer,
    // #1283 (FR-20 B52): what is still at work, for a handover's drain.
    work: () => atWork(app.server),
    stop: stopNow,
    // FR-20.18 (#350): the setup console's view of this server: the orgs homed here, the desktops paired.
    setup: async () => (await import('services/biz/node/setup-facts')).setupFacts(),
    // B51 step 3: the supervisor's word to serve (`front/standby.ts#serve`), in the handover's hold. Every part named here.
    serve: async gone => ({ ...(await serve({
      database: databaseAnswers,
      migrate: async () => (config.migrations.auto ? (await import('migrations/start')).runMarkedAgain() : null),
      // #1448: read again here, before anything is written: the supervisor's status may be 10 s old.
      indexCheck: async () => (await import('db/indexes/verify')).missingDeclaredIndexes(),
      // Row 94: once no step waits (a refused serve writes nothing), the devices the server held over TCP are lost until
      // it opens them after its word. FR-20.136: and those of the bridges that an API ended hard still held.
      markLost: devicesOfTheGoneAreLost,
      checks: legalSeriesChecks,
      // Its standby built no index, and Mongoose builds a model's once: built now, before it serves.
      indexes: async () => {
        ;(await import('db/connection')).buildFromNowOn()
        const failed = await (await import('db/indexes/verify')).buildDeclaredIndexes()
        if (failed.length) logger.warn({ failed }, 'Told to serve: some declared indexes did not build (the verification says which)')
      },
      handlers: () => { Object.assign(handlers, serving) },
      atWord: async () => ({
        schedulers: (await import('services/scheduler/registry')).schedulerHealth().length,
        devicesOpen: (await import('fiscal/fiscal-device.service')).getActiveDeviceIds().length,
      }),
      afterWord: async () => {
        if (config.migrations.auto) {
          await (await import('migrations/start')).finishMarkedSteps({ db: mongoose.connection.db! })
            .catch((e: unknown) => logger.error({ err: e instanceof Error ? e.message : String(e) }, 'The marked migration steps could not be marked finished: the next run takes them again'))
        }
        await startTasksAndSchedulers(gone)
      },
    }, logger)) }),
    ...(standby ? {} : serving),
  } satisfies ControlHandlers)
  const control = earlyControl ?? startControlSocket(config.front.controlSocket, config.front.secret, handlers)
  stopDeps.closeControl = control.close
  if (standby) standbyPhase('ready')
  logger.info({ socket: config.front.controlSocket }, 'Control socket listening')
}

// ── Cold-start mitigation ──────────────────────────────────────────────────────
// Schema compilation for ALL models now runs in db/connection.ts (warmupSchemas) on every
// connect AND reconnect. Here we additionally PRIME the heaviest real-data aggregations
// against the FIRST REAL org, so mongod caches their working set + query plans. The previous
// warmup queried a dummy org that matched zero docs, so the product-ledger / dashboard
// $lookup stages never executed and the cache stayed cold — the first real request still
// paid the multi-second tax. Best-effort; runs on boot and on reconnect.
async function runDataPriming() {
  const start = Date.now()
  try {
    const { Org, Product } = await import('db/models')
    const org = await Org.findOne().select({ _id: 1 }).lean()
    if (!org) return // fresh DB — nothing real to prime
    const orgId = String((org as any)._id)
    const product = await Product.findOne({ orgId }).select({ _id: 1 }).lean()
    const { getProductLedger } = await import('services/biz/product-ledger.service')
    const { getInvoiceSummary } = await import('services/biz/invoice-summary.service')
    await Promise.all([
      product
        ? getProductLedger(orgId, String((product as any)._id), { page: 0, size: 1 }).catch(() => null)
        : Promise.resolve(null),
      getInvoiceSummary(orgId, { direction: 'outgoing' }).catch(() => null),
    ])
    logger.info({ duration: Date.now() - start, orgId }, 'Mongo data priming complete')
  } catch (e) {
    logger.warn({ error: (e as any)?.message }, 'Mongo data priming failed')
  }
}

// Re-prime hot aggregations when Mongoose reconnects (db/connection.ts re-warms schemas
// on the same event). Otherwise the first post-reconnect product-ledger/dashboard hit
// pays the cold-cache tax again.
import { mongoose } from 'db/connection'
mongoose.connection.on('reconnected', () => {
  logger.info('Mongoose reconnected — re-priming hot aggregations')
  runDataPriming().catch(e => logger.warn({ error: (e as any)?.message }, 'Reconnect priming failed'))
})

// ── Start-up tasks and schedulers (FR-20.23, plan step P0a-6) ─────────────────────────────
// Each runs on its own. They used to share one `try { … } catch { }`: a throw in the data priming,
// the fiscal reset or the first NTP check silently left every scheduler after it unstarted — no
// backups, no digest, no retention until the next restart, and nothing in the logs.
async function startTasksAndSchedulers(gone: string[] = config.front.gone): Promise<void> {
  // A stop asked for in the first 100 ms: nothing starts that the stop has already halted.
  if (isStopping()) return
  const once = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run()
    } catch (e: any) {
      logger.warn({ task: name, error: e?.message }, 'Start-up task failed — the others run regardless')
    }
  }

  // FR-24.46: no reset of every device at boot. With two pods it marked offline the devices the
  // sibling held; the `fiscal-presence` scheduler below marks offline only what no live row holds.
  // FR-25 §3.12: every org's keys open here or an operator hears about it, and what older rows still
  // hold in clear gets sealed. Safe to run on every start: a row done once no longer matches.
  await once('personal-data', async () => {
    const { checkPersonalDataKeys } = await import('services/biz/personal-data/personal-data.service')
    const { sealPlainEmployees } = await import('services/biz/personal-data/employee-personal')
    const { homeScope } = await import('db/home/home')
    await checkPersonalDataKeys()
    await sealPlainEmployees(await homeScope())
  })
  // FR-25 §3.10: the law's dated values. Global reference data: a master holds at most a cache.
  if (nodeRole() === 'global') {
    await once('payroll-parameters', async () => {
      const { seedPayrollParameters } = await import('services/biz/payroll/bg/parameters.service')
      await seedPayrollParameters()
    })
  }
  // FR-21.28: say at startup when the cash register will answer 503 until `bun run migrate` (0009).
  await once('cash-register-readiness', async () => {
    const { logRegisterReadiness } = await import('services/biz/cash-register/freeze-check')
    await logRegisterReadiness()
  })
  // Warms caches; nothing waits for it.
  void once('data-priming', runDataPriming)
  // FR-29.24/.25: every model's index build awaited, and what did not build said: in the log, a guard index at error
  // level (D-7), and in the sys-admin health. The server serves regardless; nothing waits for it.
  void once('index-verification', async () => {
    const { verifyIndexes } = await import('db/indexes/verify')
    const report = await verifyIndexes()
    for (const f of report.failures) {
      if (f.guards) logger.error({ model: f.model, index: f.index, guards: f.guards, reason: f.reason }, 'A guard index is missing: what it guards is not refused')
      else logger.warn({ model: f.model, index: f.index, reason: f.reason }, 'A declared index did not build')
    }
    logger.info({ models: report.models, failures: report.failures.length }, 'Indexes verified')
  })

  const { startSchedulers } = await import('services/scheduler/registry')
  const { scheduledJobs } = await import('./scheduled-jobs.js')
  // FR-20.127: first, so that each job's first tick finds its lease free. Nothing but the schedulers waits for it.
  await (await import('services/scheduler/dead-holders')).takeOverFromGone(gone)
  // A stop asked for meanwhile has halted them.
  if (isStopping()) return
  await startSchedulers(await scheduledJobs())
  // B51 step 4 (row 94): on a master, beside its schedulers, each fiscal device it held over TCP before its stop, opened
  // again once no live presence row of another process holds it (20 s at most). At a start, and at a standby's serve
  // after its word: never before it. Nothing waits for it.
  if (config.node.role === 'master' && !isStopping()) {
    void once('fiscal-server-held', async () => (await import('./websocket/fiscal-server-holds.js')).reopenServerHeld())
  }
}
// B51: a standby starts no start-up task and no scheduler: no lease taken, no fiscal device opened (the time sync is
// one), no index built by the verification, nothing written. Its serve (`front/standby.ts#serve`) starts them only
// after its word that it serves, so an API ended before that word holds nothing.
if (!standby) setTimeout(() => { void startTasksAndSchedulers() }, 100)

// Graceful shutdown (FR-20.23): the same stop as the control socket's — the listener closes, an
// in-flight receipt finishes, the fiscal devices disconnect. `front/graceful-stop.ts`.
process.on('SIGTERM', () => stopNow('SIGTERM'))
process.on('SIGINT', () => stopNow('SIGINT'))

export type App = typeof app
