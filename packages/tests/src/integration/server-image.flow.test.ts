import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, testDbUri } from '../setup'
import { mongoose } from 'db/connection'
import { runMigrations } from 'migrations/runner'
import { APP_REGISTRY } from 'config/constants'
import { MANIFEST, REPO_ROOT, suptoVersion, type ServerManifest } from '../../../../scripts/lib/server-package.ts'
import { IMAGE_BROWSER_DIR, IMAGE_PACKAGE_DIR } from '../../../../scripts/check-image.ts'

/**
 * FR-20 B03: the two images of a deploy, run as production runs them.
 *
 *   LGR_SERVER_IMAGE  what production serves: the server package (the Dockerfile's `runtime` target)
 *   LGR_OPS_IMAGE     the workspace, for the scheduled jobs and the scripts pod (`ops`)
 *   LGR_IMAGE_COMMIT  the commit they were built from, when whoever built them says so
 *
 * Runs only when an image is named: CI's `production image` job builds both and then runs this
 * file, on Linux with a Docker daemon. `bun run test` names none and skips it.
 *
 * The containers get what the pod gets: uid 1000, a read-only root, no capability, no new
 * privileges, a writable /tmp and home, the uploads volume, and the volume's owner set by the
 * pod's init step, run here from the same image with the two capabilities it has there. These are
 * copies of the manifests in the deploy repository: a change there is a change here.
 *
 * What the cases hold:
 *   - the server image is production by itself (nothing here names NODE_ENV, the UI root, the
 *     uploads directory or the PDF browser), holds the package and the browser and nothing beside
 *     them, serves every app's page, signs in, prints a PDF and stops on SIGTERM;
 *   - everything that used to run from the workspace in the server's image has it in the other
 *     one: the nightly job's command, a script piped into the pod, a script with absolute imports.
 *     And that image never serves.
 */

const SERVER = process.env.LGR_SERVER_IMAGE ?? ''
const OPS = process.env.LGR_OPS_IMAGE ?? ''
const COMMIT = process.env.LGR_IMAGE_COMMIT ?? ''
/**
 * How Chrome is held. Its sandbox takes a user namespace, which Docker's default seccomp profile
 * refuses: so by default the print below is an unsandboxed one (PDF_CHROME_NO_SANDBOX, as in every
 * hosted job that prints). With LGR_IMAGE_CHROME_SANDBOX=1 the container runs without that
 * profile, as a pod whose manifest names none, and Chrome builds its sandbox as uid 1000 with no
 * capability: it does not start at all when it cannot, so a PDF then is a sandboxed print. The
 * case on the PDF browser below holds both halves of that.
 */
const SANDBOXED = process.env.LGR_IMAGE_CHROME_SANDBOX === '1'

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64')
const freePort = () => {
  const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = s
  s.stop(true)
  return port
}
const PORT = freePort()
const BASE = `http://127.0.0.1:${PORT}`
const RUN = `lgr-b03-${process.pid}-${Date.now().toString(36)}`
const UPLOADS = `${RUN}-uploads`
const SERVER_NAME = `${RUN}-server`
const OPS_NAME = `${RUN}-ops`
/** Every container this file starts, so the end removes them whatever happened in between. */
const started = new Set<string>()

async function docker(args: string[], opts: { stdin?: string, timeoutMs?: number } = {}) {
  const proc = Bun.spawn(['docker', ...args], { stdin: opts.stdin === undefined ? 'ignore' : Buffer.from(opts.stdin), stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? 120_000)
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  clearTimeout(timer)
  return { code, stdout, out: stdout + stderr }
}

/** A container that runs to its end: its exit code and what it said. Removed either way. */
async function runOnce(name: string, flags: string[], image: string, command: string[] = [], timeoutMs = 120_000) {
  const container = `${RUN}-${name}`
  started.add(container)
  try {
    return await docker(['run', '--name', container, ...flags, image, ...command], { timeoutMs })
  } finally {
    await docker(['rm', '-f', container])
  }
}

/**
 * The pod's security context and mounts (the Deployment's `lgr` container), as docker flags.
 * `userns`: without Docker's seccomp and AppArmor profiles, as the pod runs. The cluster's kubelet
 * gives a pod that names no seccomp profile none (its `seccompDefault` is false, read 2026-12-06),
 * and its nodes' kernel puts no AppArmor restriction on a user namespace.
 */
const podFlags = (userns: boolean) => [
  '--network', 'host',
  '--user', '1000:1000', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  ...(userns ? ['--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined'] : []),
  // The pod's two emptyDirs.
  '--tmpfs', '/tmp:rw,exec,nosuid,size=1g,mode=1777',
  '--tmpfs', '/home/bun:rw,exec,nosuid,size=256m,mode=0777',
  '-v', `${UPLOADS}:/app/uploads`,
]
const AS_THE_POD = podFlags(SANDBOXED)
/** The init step's (`uploads-owner`): root, with only the two capabilities it has there. */
const AS_THE_INIT_STEP = ['--user', '0:0', '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_READ_SEARCH', '--security-opt', 'no-new-privileges', '-v', `${UPLOADS}:/app/uploads`, '--entrypoint', '/bin/sh']
const INIT_STEP = 'find /app/uploads \\( ! -uid 1000 -o ! -gid 1000 \\) -exec chown -h 1000:1000 {} +'

/**
 * What lgr-config and lgr-secret give the process. NODE_ENV, the uploads directory, the UI root
 * and the PDF browser are left out on purpose: the image has to be right about them by itself.
 */
function podEnv(extra: Record<string, string> = {}): string[] {
  const env: Record<string, string> = {
    MONGODB_URI: testDbUri(), PORT: String(PORT), HOST: '127.0.0.1',
    JWT_SECRET: random(), DESKTOP_TOKEN_SECRET: random(), NODE_TOKEN_SECRET: random(),
    OAUTH_FRONTEND_URL: BASE, LGR_STOP_WAIT_MS: '180000',
    PDF_CHROME_NO_SANDBOX: SANDBOXED ? '' : (process.env.PDF_CHROME_NO_SANDBOX ?? ''),
    ...extra,
  }
  return Object.entries(env).filter(([, v]) => v !== '').flatMap(([k, v]) => ['-e', `${k}=${v}`])
}

const inServer = (script: string, stdin?: string) => docker(['exec', ...(stdin === undefined ? [] : ['-i']), SERVER_NAME, 'sh', '-c', script], { stdin })
const inOps = (script: string, stdin?: string) => docker(['exec', ...(stdin === undefined ? [] : ['-i']), OPS_NAME, 'sh', '-c', script], { stdin })
const label = async (image: string, name: string) => (await docker(['image', 'inspect', '-f', `{{index .Config.Labels "${name}"}}`, image])).stdout.trim()
const lines = (text: string) => text.split('\n').map(l => l.trim()).filter(Boolean)

describe.skipIf(!SERVER && !OPS)('the images of a deploy, run as production runs them', () => {
  let manifest: ServerManifest

  beforeAll(async () => {
    // Asked for and unable is a failure, never a skip: a job that could not run this must not pass.
    const able = { server: !!SERVER, ops: !!OPS, linux: process.platform === 'linux', docker: !!Bun.which('docker') }
    if (Object.values(able).includes(false)) throw new Error(`this file needs both images named, Linux and a docker client: ${JSON.stringify(able)}`)
    await setupTestDB()
    // The demo data the e2e suite signs into, written by the source seed.
    const seed = Bun.spawn(['bun', join(REPO_ROOT, 'packages', 'tests', 'src', 'helpers', 'seed.ts')], { env: { ...process.env, MONGODB_URI: testDbUri() }, stdout: 'pipe', stderr: 'pipe' })
    const [said, code] = await Promise.all([new Response(seed.stderr).text(), seed.exited])
    if (code !== 0) throw new Error(`the seed failed (${code}): ${said.slice(-800)}`)
    const volume = await docker(['volume', 'create', UPLOADS])
    if (volume.code !== 0) throw new Error(`no uploads volume: ${volume.out}`)
  }, 300_000)

  afterAll(async () => {
    await docker(['rm', '-f', SERVER_NAME, OPS_NAME, ...started])
    await docker(['volume', 'rm', '-f', UPLOADS])
    await teardownTestDB()
  }, 120_000)

  it('each image says which target and which commit it is, as the deploy reads before it pushes', async () => {
    expect(await label(SERVER, 'lgr.target')).toBe('runtime')
    expect(await label(OPS, 'lgr.target')).toBe('ops')
    if (COMMIT) {
      expect(await label(SERVER, 'lgr.commit')).toBe(COMMIT)
      expect(await label(OPS, 'lgr.commit')).toBe(COMMIT)
    }
  })

  it('the pod\'s init step runs in the server image and leaves the uploads volume to the user that serves', async () => {
    // A volume as a restore or an older release left it: root's files, and a link.
    const made = await runOnce('volume', ['--user', '0:0', '-v', `${UPLOADS}:/app/uploads`, '--entrypoint', '/bin/sh'], SERVER, ['-c',
      'mkdir -p /app/uploads/org1/docs && echo x > /app/uploads/org1/docs/a.pdf && ln -s a.pdf /app/uploads/org1/docs/link && chown -R -h 0:0 /app/uploads'])
    expect({ step: 'a root-owned volume', code: made.code, out: made.out }).toEqual({ step: 'a root-owned volume', code: 0, out: '' })

    const init = await runOnce('init', AS_THE_INIT_STEP, SERVER, ['-c', INIT_STEP])
    expect({ step: 'the init step', code: init.code, out: init.out }).toEqual({ step: 'the init step', code: 0, out: '' })

    // Nothing is left to another owner, and the server's user writes there.
    const after = await runOnce('owner', ['--user', '1000:1000', '--read-only', '--cap-drop', 'ALL', '-v', `${UPLOADS}:/app/uploads`, '--entrypoint', '/bin/sh'], SERVER, ['-c',
      'find /app/uploads \\( ! -uid 1000 -o ! -gid 1000 \\) | wc -l; echo y > /app/uploads/org1/docs/b.pdf && echo written'])
    expect(lines(after.stdout)).toEqual(['0', 'written'])
  }, 120_000)

  it('the server image is production by itself: without its secrets it refuses to start', async () => {
    const refused = await runOnce('refused', [...AS_THE_POD, ...podEnv({ JWT_SECRET: '' })], SERVER, [], 90_000)
    expect(refused.code).not.toBe(0)
    expect(refused.out).toContain('JWT_SECRET is not set')
  }, 120_000)

  it('boots as the pod runs it, holds only the package and the PDF browser, and serves, signs in and prints', async () => {
    const run = await docker(['run', '-d', '--name', SERVER_NAME, '--memory', '2g', '--cpus', '1', ...AS_THE_POD, ...podEnv(), SERVER])
    expect({ step: 'start', code: run.code, out: run.code === 0 ? '' : run.out }).toEqual({ step: 'start', code: 0, out: '' })
    // The startup probe's own budget: 2 s, then 82 tries 2 s apart.
    const deadline = Date.now() + 166_000
    for (;;) {
      const ready = await fetch(`${BASE}/api/ready`).then(r => r.status === 200, () => false)
      if (ready) break
      if (Date.now() > deadline) throw new Error(`the image did not answer /api/ready within the startup probe's 166 s. It said:\n${(await docker(['logs', '--tail', '80', SERVER_NAME])).out}`)
      await Bun.sleep(500)
    }
    expect((await fetch(`${BASE}/api/health`)).status).toBe(200)

    // ── what runs, as whom, from where, with what the image itself names ──
    const state = await inServer([
      'id -u', 'cat /proc/1/comm',
      'for p in /proc/[0-9]*; do if [ "$(cat $p/comm 2>/dev/null)" = bun ]; then readlink $p/cwd; fi; done | sort -u',
      'ls -A /app | sort | tr "\\n" " "; echo',
      'echo "$NODE_ENV $LGR_UI_ROOT $UPLOAD_DIR $PUPPETEER_EXECUTABLE_PATH"',
    ].join('; '))
    expect(lines(state.stdout)).toEqual([
      '1000', 'tini', `/app/${IMAGE_PACKAGE_DIR}`,
      `${IMAGE_BROWSER_DIR} ${IMAGE_PACKAGE_DIR} uploads`,
      `production /app/${IMAGE_PACKAGE_DIR}/ui /app/uploads /app/${IMAGE_BROWSER_DIR}/chrome-headless-shell`,
    ])
    // The root is read-only: the volume, /tmp and the home are where it writes.
    const writes = await inServer('for d in /app /app/package /app/package/app /app/chrome /app/uploads /tmp /home/bun; do if touch $d/.probe 2>/dev/null; then rm -f $d/.probe; echo "$d rw"; else echo "$d ro"; fi; done')
    expect(lines(writes.stdout)).toEqual(['/app ro', '/app/package ro', '/app/package/app ro', '/app/chrome ro', '/app/uploads rw', '/tmp rw', '/home/bun rw'])
    // No workspace, no dependencies, no script that is not in the package.
    const absent = await inServer('for p in /app/packages /app/node_modules /app/scripts /app/.cache /app/Dockerfile /app/package.json; do if [ -e $p ]; then echo "present $p"; fi; done')
    expect(absent.out.trim()).toBe('')

    // ── the package it serves: the manifest the deploy's SUPTO gate reads from the pod ──
    manifest = JSON.parse((await inServer(`cat /app/${IMAGE_PACKAGE_DIR}/${MANIFEST}`)).stdout)
    expect({ name: manifest.name, testKeys: manifest.testKeys, supto: manifest.supto, ui: manifest.ui }).toEqual({ name: 'lgr-server', testKeys: false, supto: suptoVersion(), ui: ['web'] })
    if (COMMIT) expect({ commit: manifest.commit, dirty: manifest.dirty }).toEqual({ commit: COMMIT, dirty: false })

    // ── every app's page, from the one SPA, with its assets under /ui/ ──
    for (const path of ['/', '/app-hub', ...Object.values(APP_REGISTRY).map(a => a.path), '/inventory/products']) {
      const res = await fetch(`${BASE}${path}`)
      expect({ path, status: res.status, shell: /\/ui\/[^"']+\.js/.test(await res.text()) }).toEqual({ path, status: 200, shell: true })
    }
    const asset = (await (await fetch(`${BASE}/inventory/products`)).text()).match(/\/ui\/[^"']+\.js/)?.[0]
    expect({ asset, status: (await fetch(`${BASE}${asset}`)).status }).toEqual({ asset, status: 200 })
    // A till's stored address still leads to a page, and an unknown API route is a 404, never the shell.
    const till = await fetch(`${BASE}/pos/`, { redirect: 'manual' })
    expect({ status: till.status, location: till.headers.get('location') }).toEqual({ status: 302, location: '/invoicing/cash-sales/new' })
    expect((await fetch(`${BASE}/api/__smoke_unknown_route__`)).status).toBe(404)

    // ── sign in, and a PDF printed by the image's own browser ──
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgSlug: 'acme-corp', username: 'admin', password: 'test123' }),
    })
    expect({ step: 'login', status: login.status }).toEqual({ step: 'login', status: 200 })
    const { token, org } = (await login.json()) as any
    const auth = { authorization: `Bearer ${token}` }
    const listed = await fetch(`${BASE}/api/org/${org.id}/invoices?page=1&size=1`, { headers: auth })
    expect({ step: 'invoice list', status: listed.status }).toEqual({ step: 'invoice list', status: 200 })
    const invoice = ((await listed.json()) as any).invoices[0]
    const pdf = await fetch(`${BASE}/api/org/${org.id}/invoicing/export/${invoice._id}?format=pdf`, { headers: auth })
    expect({ step: 'pdf', status: pdf.status, said: pdf.status === 200 ? '' : (await pdf.text()).slice(0, 400) }).toEqual({ step: 'pdf', status: 200, said: '' })
    expect(new TextDecoder().decode((await pdf.arrayBuffer()).slice(0, 5))).toBe('%PDF-')
    // It was the browser in /app/chrome: the image holds no other.
    const browsers = await inServer('find / -xdev \\( -name chrome -o -name chrome-headless-shell -o -name "chrome-linux*" \\) -not -path "/proc/*" 2>/dev/null | sort | tr "\\n" " "')
    expect(browsers.stdout.trim()).toBe(`/app/${IMAGE_BROWSER_DIR} /app/${IMAGE_BROWSER_DIR}/chrome-headless-shell`)
  }, 420_000)

  it('its PDF browser builds its sandbox as the pod\'s user, and does not start where it cannot', async () => {
    // The browser alone, with the server's own flag, printing one line. No `--no-sandbox`: the
    // server passes none as uid 1000 (reporting's chromeArgs), and neither does the pod's config.
    const print = ['-c', [
      `/app/${IMAGE_BROWSER_DIR}/chrome-headless-shell --disable-dev-shm-usage --print-to-pdf=/tmp/p.pdf 'data:text/html,<p>sandboxed</p>' >/tmp/chrome.log 2>&1`,
      'code=$?',
      'if [ "$(head -c 5 /tmp/p.pdf 2>/dev/null)" = "%PDF-" ]; then echo printed; else echo "not printed, exit $code"; tail -n 3 /tmp/chrome.log; fi',
      'if grep -q "No usable sandbox" /tmp/chrome.log; then echo "no usable sandbox"; fi',
    ].join('; ')]
    // Where no user namespace is given (Docker's own seccomp profile, as a pod under
    // `RuntimeDefault` would have), it refuses: a print in this image is never silently unsandboxed.
    const refused = await runOnce('chrome-refused', [...podFlags(false), '--entrypoint', '/bin/sh'], SERVER, print)
    const said = lines(refused.stdout)
    expect({ refused: !!said[0]?.startsWith('not printed'), why: said.includes('no usable sandbox') ? 'no usable sandbox' : refused.out.slice(-400) })
      .toEqual({ refused: true, why: 'no usable sandbox' })
    // Where one is (the pod's own context), it builds its sandbox and prints: the print the server
    // made above was a sandboxed one. A runner that cannot give one proves only the refusal.
    if (SANDBOXED) {
      const sandboxed = await runOnce('chrome-sandboxed', [...podFlags(true), '--entrypoint', '/bin/sh'], SERVER, print)
      expect(lines(sandboxed.stdout)).toEqual(['printed'])
    }
  }, 120_000)

  it('keeps what the pod\'s hooks and the recipes that stay in the server\'s pod need', async () => {
    // preStop sleeps, the document push unpacks a tar into the volume and counts, a deploy check
    // greps the built SPA, and the mail key check reads `printenv` through `cut`.
    const tools = await inServer('for t in sh sleep find chown tar gzip mkdir wc printenv cut cat grep; do command -v $t >/dev/null || echo "missing $t"; done')
    expect(tools.out.trim()).toBe('')
    const pushed = await inServer('mkdir -p /tmp/in/2026-12-06 && echo doc > /tmp/in/2026-12-06/a.pdf && tar czf /tmp/in.tgz -C /tmp/in . && mkdir -p /app/uploads/org1/push && tar xzf /tmp/in.tgz -C /app/uploads/org1/push && find /app/uploads/org1/push -type f -iname "*.pdf" | wc -l')
    expect(pushed.stdout.trim()).toBe('1')
    const built = await inServer(`grep -rlF -- 'name="lgr-build"' /app/${IMAGE_PACKAGE_DIR}/ui/web | wc -l`)
    expect(Number(built.stdout.trim())).toBeGreaterThan(0)
  }, 120_000)

  it('its migrate reads what a source runner applied as applied', async () => {
    await runMigrations({ db: mongoose.connection.db! })
    const status = await runOnce('migrate', [...AS_THE_POD, ...podEnv()], SERVER, ['bun', 'app/migrate.js', '--status'], 180_000)
    expect({ code: status.code, out: status.code === 0 ? '' : status.out.slice(-600) }).toEqual({ code: 0, out: '' })
    expect(status.out).not.toContain('changed')
    expect(status.out).not.toContain('pending')
  }, 240_000)

  it('stops by its own hook on SIGTERM, well inside the pod\'s grace', async () => {
    const at = Date.now()
    const stopped = await docker(['stop', '-t', '60', SERVER_NAME], { timeoutMs: 90_000 })
    expect(stopped.code).toBe(0)
    const [code, oom] = (await docker(['inspect', '-f', '{{.State.ExitCode}} {{.State.OOMKilled}}', SERVER_NAME])).stdout.trim().split(' ')
    // 137 is the kill after the wait ran out: anything else is the server's own exit.
    expect({ killed: code === '137', oom, inTime: Date.now() - at < 45_000 }).toEqual({ killed: false, oom: 'false', inTime: true })
  }, 120_000)

  // ── the workspace image: the jobs' and the scripts pod's ──

  it('the workspace image only waits when nothing names a command: it never serves', async () => {
    const run = await docker(['run', '-d', '--name', OPS_NAME, ...AS_THE_POD, ...podEnv(), OPS])
    expect({ step: 'start', code: run.code, out: run.code === 0 ? '' : run.out }).toEqual({ step: 'start', code: 0, out: '' })
    await Bun.sleep(3000)
    const state = await inOps('id -u; cat /proc/1/comm; tr "\\0" " " < /proc/1/cmdline; echo; echo "$NODE_ENV"; pwd; for p in /proc/[0-9]*; do cat $p/comm 2>/dev/null; done | sort -u | tr "\\n" " "')
    const [uid, init, command, nodeEnv, cwd, processes] = lines(state.stdout)
    expect({ uid, init, command, nodeEnv, cwd }).toEqual({ uid: '1000', init: 'tini', command: '/usr/bin/tini -- sleep infinity', nodeEnv: 'production', cwd: '/app' })
    expect((processes ?? '').split(' ')).not.toContain('bun')
    // Nothing listens where the server would.
    expect(await fetch(`${BASE}/api/health`).then(() => 'answers', () => 'nothing listens')).toBe('nothing listens')
    // The workspace is there, with the built SPA a deploy check greps.
    const holds = await inOps('for p in /app/scripts/org-clone.ts /app/packages/db/src/connection.ts /app/node_modules /app/packages/web/dist/index.html /app/packages/config/src/supto.json; do if [ ! -e $p ]; then echo "missing $p"; fi; done')
    expect(holds.out.trim()).toBe('')
  }, 120_000)

  it('a script piped into the scripts pod runs with the workspace and the server\'s environment', async () => {
    // The recipe sessions use: a file over stdin, run where `mongoose` resolves.
    const piped = await inOps('cd /app/packages/db && bun -', [
      'const mongoose = require("mongoose")',
      ';(async () => {',
      '  await mongoose.connect(process.env.MONGODB_URI)',
      '  console.log("ORGS " + await mongoose.connection.db.collection("orgs").countDocuments({ slug: { $in: ["acme-corp", "beta-inc"] } }))',
      '  await mongoose.disconnect()',
      '})().catch(e => { console.error(e); process.exit(1) })',
      '',
    ].join('\n'))
    expect({ code: piped.code, said: lines(piped.stdout).includes('ORGS 2') ? 'ORGS 2' : piped.out.slice(-600) }).toEqual({ code: 0, said: 'ORGS 2' })

    // And the other one: a file put in /tmp (the root is read-only), importing the sources by their absolute paths.
    const put = await inOps('cat > /tmp/q.ts', [
      'import { connectDB, disconnectDB, mongoose } from "/app/packages/db/src/connection.ts"',
      'await connectDB({ readOnly: true })',
      'console.log("ORGS " + await mongoose.connection.db!.collection("orgs").countDocuments({ slug: { $in: ["acme-corp", "beta-inc"] } }))',
      'await disconnectDB()',
      '',
    ].join('\n'))
    expect(put.code).toBe(0)
    const ran = await inOps('cd /app && bun /tmp/q.ts')
    expect({ code: ran.code, said: lines(ran.stdout).includes('ORGS 2') ? 'ORGS 2' : ran.out.slice(-600) }).toEqual({ code: 0, said: 'ORGS 2' })
  }, 180_000)

  it('the nightly job\'s command runs from the workspace image, in its directory', async () => {
    // The CronJob: workingDir /app, args `bun scripts/org-clone.ts sync --execute`. Here its read-only `status`.
    const job = await runOnce('job', [...AS_THE_POD, ...podEnv(), '-w', '/app'], OPS, ['bun', 'scripts/org-clone.ts', 'status', '--pairs', 'acme-corp:beta-inc'], 180_000)
    expect({ code: job.code, out: job.code === 0 ? '' : job.out.slice(-800) }).toEqual({ code: 0, out: '' })
    expect(job.out).toContain('acme-corp (')
    expect(job.out).toContain(') vs beta-inc (')
  }, 240_000)
})
