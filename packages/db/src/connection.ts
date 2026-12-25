import mongoose from 'mongoose'
import { config } from 'config'

let isConnected = false
let warmupHooked = false

/**
 * #1628: how long the database has said nothing, counted on the steady clock and not on the wall clock.
 *
 * Mongoose (8.24.7, `lib/connection.js`, `readyState`) calls a connection down when `Date.now()` is two heartbeats
 * (20 s) past `_lastHeartbeatAt`, which it stamps with `Date.now()` at each heartbeat of the driver. A clock set forward
 * by 20 s or more made that true with the database there, until the next heartbeat (up to 10 s): each role read as none
 * (a false 403), and each transaction waited out Mongoose's 10 s buffer and failed. Kept here as a moment of the steady
 * clock, the stamp moves with a clock that is set, so only real silence counts, and two heartbeats of it still do.
 * The driver's own word that it lost the database (`_readyState`) is not touched.
 *
 * A Mongoose that stamps another field ignores this one: `integration/clock-forward.flow.test.ts` fails then.
 */
function countSilenceOnSteadyClock(connection: mongoose.Connection): void {
  let heardAt: number | null = null
  Object.defineProperty(connection, '_lastHeartbeatAt', {
    configurable: true,
    enumerable: true,
    get: () => (heardAt === null ? null : Date.now() - (performance.now() - heardAt)),
    set: (at: number | null) => { heardAt = typeof at === 'number' ? performance.now() - (Date.now() - at) : null },
  })
}
countSilenceOnSteadyClock(mongoose.connection)

/**
 * Comprehensive schema warmup: touch EVERY registered model once so Mongoose compiles its
 * schema + first query plan up front, instead of paying that cost on the first real request
 * for each module. Cheap (one indexed findOne per model, run in parallel) and best-effort.
 *
 * Wired to both the `connected` and `reconnected` events below, so it runs on the initial
 * connect AND again after any mongo rolling-restart / network blip — otherwise the first
 * post-reconnect request to a given module pays the cold-start tax again.
 */
export async function warmupSchemas(): Promise<void> {
  try {
    // Ensure all models are registered (importing the barrel registers them as a side effect),
    // regardless of import ordering at the call site.
    await import('./models/index.js')
    const models = Object.values(mongoose.models)
    const start = Date.now()
    await Promise.all(
      models.map((m) => m.findOne().lean().exec().catch(() => null)),
    )
    console.log(`[db] schema warmup: ${models.length} models in ${Date.now() - start}ms`)
  } catch (e) {
    console.warn('[db] schema warmup failed:', (e as any)?.message)
  }
}

function hookWarmup(): void {
  if (warmupHooked) return
  warmupHooked = true
  // Register BEFORE mongoose.connect so the initial `connected` event also triggers warmup.
  mongoose.connection.on('connected', () => { void warmupSchemas() })
  mongoose.connection.on('reconnected', () => { void warmupSchemas() })
}

/** FR-20.127: every connection of a master's API carries the API's name (`services/scheduler/dead-holders.ts`). */
const APP_NAME = 'lgr-api#'
export const appNameOf = (instance: string) => APP_NAME + instance
export const instanceOfAppName = (name: unknown): string | undefined => (typeof name === 'string' && name.startsWith(APP_NAME) ? name.slice(APP_NAME.length) : undefined)

/**
 * `readOnly`: registering a model builds its indexes and its collection, unless told not to. B51: an API that stands
 * by beside the one that serves connects so (`api/src/front/standby.ts`): it builds no index, not even a plain one,
 * and creates no collection; a new version's plain index is built by a marked migration step (`registry.ts#BESIDE`).
 */
export async function connectDB(opts: { readOnly?: boolean } = {}): Promise<typeof mongoose> {
  if (isConnected) return mongoose
  hookWarmup()
  const conn = await mongoose.connect(config.mongodb.uri, {
    ...(opts.readOnly ? { autoIndex: false, autoCreate: false } : {}),
    ...(config.front.instance ? { appName: appNameOf(config.front.instance) } : {}),
  })
  isConnected = true
  return conn
}

/**
 * B51 step 3: the connection of an API that stood by, as it begins to serve: indexes and collections are built again
 * from here on, as on any connection. ⚠ Not for the models already met: Mongoose builds a model's indexes ONCE, at its
 * `init()`, which on the standby's connection built none and is not made again. Those are built by
 * `indexes/verify.ts#buildDeclaredIndexes`, which the serve calls next.
 */
export function buildFromNowOn(): void {
  mongoose.connection.config.autoIndex = true
  mongoose.connection.config.autoCreate = true
}

export async function disconnectDB(): Promise<void> {
  if (!isConnected) return
  await mongoose.disconnect()
  isConnected = false
}

export { mongoose }
