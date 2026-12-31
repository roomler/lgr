import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readReleaseFile } from '../../../../scripts/assemble-server-home.ts'

/**
 * FR-20.137: at a handover the supervisor of one release starts and stops the API of the next. Two lines of a release
 * say how old the other one may be: `oldestSupervisor` and `oldestApi` (`packages/server/release.json`). A person sets
 * them, so this test holds what the two say to each other, and fails when that changes.
 *
 * WHEN IT FAILS, ask of the change, in both directions:
 * - Does an API of this release still run under a supervisor of `oldestSupervisor`, which asks and says only what is
 *   recorded here? If not, raise `oldestSupervisor` to the release that carries the change.
 * - Does a supervisor of this release still start, drain and stop an API of `oldestApi`? If not, raise `oldestApi`.
 * Something that was added, and that the older one may leave out, raises neither. Then record the talk as it is now, and
 * the lines with it. A line that is too new costs a restart; one that is too old, a handover that fails in a shop.
 */
const RECORDED = {
  oldestSupervisor: '0.1.18',
  oldestApi: '0.1.18',
  /** What the API answers on its control socket. */
  answered: [
    'GET /fiscal', 'GET /moves', 'GET /replication', 'GET /setup', 'GET /status', 'GET /work', 'POST /backup', 'POST /backup/room', 'POST /drain', 'POST /drain/end',
    'POST /migrations/release', 'POST /replication/blob', 'POST /replication/page', 'POST /replication/resend', 'POST /serve', 'POST /stop', 'POST /way-back/cloud', 'POST /way-back/take-up',
  ],
  /** What the supervisor asks there, with the words of the question. */
  asked: [
    '/backup', '/backup/room?peak={peak}&stays={stays}', '/backup?byHand=1', '/drain', '/drain/end', '/fiscal', '/migrations/release', '/moves', '/replication/blob', '/replication/page', '/replication/resend',
    '/serve?gone={}', '/setup', '/status', '/stop', '/stop?onlyIfIdle=1', '/way-back/cloud', '/way-back/take-up?ask={ask}', '/work',
  ],
  /** What the supervisor puts into the environment of the API. */
  told: [
    'HOST', 'HTTPS_PROXY', 'HTTP_PROXY', 'LGR_API_GONE', 'LGR_API_INSTANCE', 'LGR_API_MODE', 'LGR_CONTROL_SOCKET', 'LGR_DESKTOP_RELEASES_DIR',
    'LGR_FISCAL_STOP_WAIT_MS', 'LGR_FRONT_HOSTS', 'LGR_FRONT_SECRET', 'LGR_LAN_CA_FINGERPRINT', 'LGR_LAN_STATE_FILE', 'LGR_LAN_URL',
    'LGR_LICENCE_DIR', 'LGR_MIGRATIONS_CONTRACT', 'LGR_MIGRATIONS_FAILED_VERSIONS', 'LGR_MIGRATIONS_LEFT_VERSION', 'LGR_NODE_CREATED_AT', 'LGR_NODE_ID',
    'LGR_NODE_ROLE', 'LGR_NODE_SEAL_PUB_FILE', 'LGR_NODE_TOKEN_FILE', 'LGR_PDF_TOOLS_DIR', 'LGR_REGISTRATION_FILE', 'LGR_SERVER_VERSION', 'LGR_STOP_WAIT_MS',
    'LGR_UI_ROOT', 'MIGRATIONS_AUTO', 'MONGODB_URI', 'NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'NO_PROXY', 'PORT', 'PUPPETEER_EXECUTABLE_PATH', 'UPLOAD_DIR', 'UV_THREADPOOL_SIZE',
  ],
  /** What it reads in the answers of a standby and of a handover's asks. */
  read: [
    'check', 'count', 'error', 'idle', 'inWork', 'indexes', 'migrations', 'missing', 'mode', 'ms', 'name', 'ok', 'paused', 'phase', 'problems', 'ready',
    'serving', 'standby', 'steps', 'version', 'waiting', 'what', 'work',
  ],
}

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
/** A source of the supervisor, without its tests. */
const rust = (name: string) => readFileSync(join(ROOT, 'packages/server/src', `${name}.rs`), 'utf8').replaceAll('\r\n', '\n').split(/\n#\[cfg\(test\)\]\n(?:pub(?:\(crate\))? )?mod /)[0]!
const found = (text: string, what: RegExp) => [...text.matchAll(what)].map(m => m.slice(1).filter(Boolean).join(' '))
const sorted = (words: string[]) => [...new Set(words)].sort()

function talk() {
  const answered = sorted(found(readFileSync(join(ROOT, 'packages/api/src/front/control-socket.ts'), 'utf8'), /request\.method === '(GET|POST)' && pathname === '([^']+)'/g))
  const routes = new Set(answered.map(a => a.split(' ')[1]))
  const asked = ['child', 'handover', 'migration_hold', 'night_restart', 'replication', 'setup', 'standby', 'supervisor', 'updates', 'way_back_page']
    .flatMap(f => found(rust(f), /"(\/[a-z][^"\s]*)"/g))
    .filter(p => routes.has(p.split('?')[0]))
  // The names given as constants, by their values.
  const names = new Map(['config', 'instance', 'migration_hold', 'standby', 'licence'].flatMap(f => [...rust(f).matchAll(/const ([A-Z_]+): &str = "([A-Z_]+)"/g)].map(m => [m[1]!, m[2]!] as const)))
  const config = rust('config')
  const built = ['fn update_env(', 'pub fn api_spec_managed('].map(f => config.slice(config.indexOf(f), config.indexOf('\n}\n', config.indexOf(f)))).join('\n') + rust('standby').split('fn prepare(')[1]!.split('\n    }\n')[0]
  const told = [names.get('INSTANCE_ENV')!, names.get('GONE_ENV')!, ...found(built, /"([A-Z][A-Z0-9_]{3,})"/g), ...found(built, /\b([A-Z][A-Z_]+_ENV)\b/g).map(n => names.get(n) ?? n)]
  const standby = rust('standby').split('pub fn read_status(')[1]!.split('/// The check of free memory')[0]!
  const read = [standby, rust('handover')].flatMap(t => [...found(t, /\["([A-Za-z]+)"\]/g), ...found(t, /Some\("([a-z]+)"\)/g)])
  return { answered, asked: sorted(asked), told: sorted(told), read: sorted(read) }
}

describe('what a supervisor and an API of two releases say to each other (FR-20.137)', () => {
  it('is what the two lines of the release were set for', () => {
    const { oldestSupervisor, oldestApi } = readReleaseFile()
    expect({ oldestSupervisor, oldestApi, ...talk() }).toEqual(RECORDED)
  })

  it('every question the supervisor asks is one the API answers', () => {
    const { asked, answered } = talk()
    expect(asked.length).toBeGreaterThan(10)
    expect(asked.map(a => a.split('?')[0]!).filter(a => !answered.some(b => b.endsWith(` ${a}`)))).toEqual([])
  })
})
