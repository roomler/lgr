#!/usr/bin/env bun
/**
 * `bun --env-file=.env.test scripts/compile-spike.ts [--package dist/lgr-server] [--target bun-linux-x64-baseline] [--starts 3]`
 *
 * The spike of FR-20 plan step P0b-9: does the server, compiled into ONE executable by
 * `bun build --compile`, boot and print?
 *
 * It compiles the server's source entry with the package's own build options, starts the executable
 * from an EMPTY directory against a seeded test database, and asks it what a master is asked first:
 * to refuse production without its signing secret, its health route, the web app, a sign-in and one
 * printed invoice. The same questions go to the form that ships (the package's bundle under the
 * pinned runtime), so the numbers have something to stand against.
 *
 * A measurement, never a build step: nothing ships what it makes. `docs/history/nodes.md` holds the
 * runs and the decision they support. Run by `.github/workflows/compile-spike.yml`.
 *
 * It needs:
 * - the server package (`bun run build:web`, then `bun run build:server`): both forms serve its `ui/`;
 * - a PDF browser named in `PUPPETEER_EXECUTABLE_PATH` (`scripts/fetch-pdf-browser.ts`);
 * - the test environment (`--env-file=.env.test`), as CI's own boot of the package has it.
 *
 * It always ends with a summary (also the job's, under GitHub Actions): for each form whether it
 * boots and prints, its size and start times, or the stage it stopped at and what it said there.
 * Exit 0 only when both forms did all of it: a reference that fails makes the comparison worthless.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ENTRIES, MANIFEST, REPO_ROOT, serverBuildOptions, type ServerManifest } from './lib/server-package.ts'

const args = process.argv.slice(2)
const option = (name: string, fallback: string): string => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? args[at + 1] ?? fallback : fallback
}
const TARGET = option('target', 'bun-linux-x64-baseline')
const STARTS = Math.max(1, Number(option('starts', '3')) || 3)
const packageArg = option('package', join('dist', 'lgr-server'))
const PKG = isAbsolute(packageArg) ? packageArg : join(process.cwd(), packageArg)
const OUT = join(REPO_ROOT, 'dist', 'compile-spike')
const EXE = join(OUT, TARGET.includes('windows') ? 'lgr-server-compiled.exe' : 'lgr-server-compiled')

/** One way to run the server. */
interface Form {
  title: string
  command: string[]
  cwd: string
  /** What it weighs, in words. */
  size: string
}

/** What a form answered. A stage that was not reached stays undefined. */
interface Answers {
  refuses?: boolean
  startsMs: number[]
  serves?: boolean
  signsIn?: boolean
  prints?: string
  stoppedAt?: string
  said?: string
}

interface Running {
  proc: ReturnType<typeof Bun.spawn>
  startedAt: number
  said: () => string
}

/** The part of mongodb-memory-server this file uses. */
interface TestDatabase {
  getUri(otherDb?: string): string
  stop(): Promise<boolean>
}

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64')
const said = (text: string) => text.trim().split('\n').slice(-25).join('\n')

// Never a random one: on a shared runner it was taken once in a while (`server-package.flow.test.ts`).
const freePort = (): number => {
  const socket = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = socket
  socket.stop(true)
  return port
}

/** A production environment, as a supervisor gives it. The same one `server-package.flow.test.ts` boots with. */
function serverEnv(port: number, uri: string): Record<string, string> {
  const wanted: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: 'production',
    MONGODB_URI: uri,
    PORT: String(port),
    HOST: '127.0.0.1',
    JWT_SECRET: random(),
    DESKTOP_TOKEN_SECRET: random(),
    NODE_TOKEN_SECRET: random(),
    OAUTH_FRONTEND_URL: `http://127.0.0.1:${port}`,
    LGR_UI_ROOT: join(PKG, 'ui'),
    MIGRATIONS_AUTO: 'false',
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(wanted)) if (value !== undefined) env[key] = value
  return env
}

function start(form: Form, env: Record<string, string>): Running {
  const startedAt = performance.now()
  const proc = Bun.spawn(form.command, { cwd: form.cwd, env, stdout: 'pipe', stderr: 'pipe' })
  // Read as it comes, so a chatty server never fills the pipe, and a boot that hangs says where.
  let text = ''
  const keep = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) text = (text + decoder.decode(chunk)).slice(-4000)
  }
  void keep(proc.stdout as ReadableStream<Uint8Array>)
  void keep(proc.stderr as ReadableStream<Uint8Array>)
  return { proc, startedAt, said: () => text }
}

async function stop(running: Running): Promise<void> {
  running.proc.kill()
  const gone = await Promise.race([running.proc.exited.then(() => true), Bun.sleep(15_000).then(() => false)])
  if (!gone) {
    running.proc.kill(9)
    await running.proc.exited
  }
}

/** Milliseconds from the spawn to the first 200 of the health route, or null: it ended or never answered. */
async function untilHealthy(running: Running, port: number): Promise<number | null> {
  const deadline = performance.now() + 90_000
  for (;;) {
    const up = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.status === 200, () => false)
    if (up) return Math.round(performance.now() - running.startedAt)
    if (running.proc.exitCode !== null || performance.now() > deadline) return null
    await Bun.sleep(25)
  }
}

/** The web app, a sign-in and one printed invoice. Returns where it stopped, or nothing. */
async function firstQuestions(port: number, answers: Answers): Promise<string | undefined> {
  const base = `http://127.0.0.1:${port}`
  const shell = await fetch(`${base}/inventory/products`)
  if (shell.status !== 200) return `the web app: its page answered ${shell.status}`
  const asset = (await shell.text()).match(/\/ui\/[^"']+\.js/)?.[0]
  if (!asset) return 'the web app: its page names no script'
  const script = await fetch(`${base}${asset}`)
  if (script.status !== 200) return `the web app: ${asset} answered ${script.status}`
  answers.serves = true

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orgSlug: 'acme-corp', username: 'admin', password: 'test123' }),
  })
  if (login.status !== 200) return `the sign-in answered ${login.status}`
  const { token, org } = (await login.json()) as { token: string; org: { id: string } }
  answers.signsIn = true

  const auth = { authorization: `Bearer ${token}` }
  const listed = await fetch(`${base}/api/org/${org.id}/invoices?page=1&size=1`, { headers: auth })
  if (listed.status !== 200) return `the invoice list answered ${listed.status}`
  const invoice = ((await listed.json()) as { invoices: { _id: string }[] }).invoices[0]
  if (!invoice) return 'the seeded organisation has no invoice to print'
  const pdf = await fetch(`${base}/api/org/${org.id}/invoicing/export/${invoice._id}?format=pdf`, { headers: auth })
  const bytes = new Uint8Array(await pdf.arrayBuffer())
  const head = new TextDecoder().decode(bytes.slice(0, 300))
  if (pdf.status !== 200) return `the print answered ${pdf.status}: ${head}`
  if (!head.startsWith('%PDF-')) return 'the print answered 200 with something that is no PDF'
  // Its size and no duration: whichever form is asked first pays for the browser's cold start.
  answers.prints = `yes, ${bytes.length.toLocaleString('en-US')} bytes`
  return undefined
}

async function ask(form: Form, uri: string): Promise<Answers> {
  const answers: Answers = { startsMs: [] }

  // NODE_ENV is read at run time: a build that inlined it starts without its signing secret.
  const bare = start(form, { ...serverEnv(freePort(), uri), JWT_SECRET: '' })
  const ended = await Promise.race([bare.proc.exited, Bun.sleep(60_000).then(() => null)])
  if (ended === null) await stop(bare)
  answers.refuses = ended !== null && ended !== 0 && bare.said().includes('JWT_SECRET is not set')
  if (!answers.refuses) {
    answers.stoppedAt = `the production guard: without its signing secret it ${ended === null ? 'was still running after 60 s' : `ended with code ${ended}`}`
    answers.said = said(bare.said())
    return answers
  }

  for (let n = 1; n <= STARTS; n++) {
    const port = freePort()
    const running = start(form, serverEnv(port, uri))
    try {
      const ms = await untilHealthy(running, port)
      if (ms === null) {
        answers.stoppedAt = `start ${n}: the health route never answered (${running.proc.exitCode === null ? 'still running after 90 s' : `it ended with code ${running.proc.exitCode}`})`
        answers.said = said(running.said())
        return answers
      }
      answers.startsMs.push(ms)
      if (n > 1) continue
      const stopped = await firstQuestions(port, answers).catch((error: unknown) => `a request failed: ${String(error)}`)
      if (stopped) {
        answers.stoppedAt = stopped
        answers.said = said(running.said())
        return answers
      }
    } finally {
      await stop(running)
    }
  }
  return answers
}

function compile(): { seconds: number; error?: string } {
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  const entry = join(REPO_ROOT, ENTRIES.find(e => e.name === 'server')!.source)
  // The package's own externals and defines, so the two forms differ in nothing but their shape.
  const options = serverBuildOptions(entry, OUT, 'server')
  const flags = [
    ...(options.external ?? []).flatMap(name => ['--external', name]),
    ...Object.entries(options.define ?? {}).flatMap(([key, value]) => ['--define', `${key}=${value}`]),
  ]
  const started = performance.now()
  const built = Bun.spawnSync([process.execPath, 'build', '--compile', `--target=${TARGET}`, entry, '--outfile', EXE, ...flags], {
    cwd: REPO_ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const seconds = (performance.now() - started) / 1000
  if (built.exitCode === 0 && existsSync(EXE)) return { seconds }
  return { seconds, error: said(built.stdout.toString() + built.stderr.toString()) || `bun build ended with code ${built.exitCode}` }
}

async function startDatabase(): Promise<TestDatabase> {
  // The test database is the test package's dependency, and the install is isolated: resolved from there.
  const found = Bun.resolveSync('mongodb-memory-server', join(REPO_ROOT, 'packages', 'tests'))
  const { MongoMemoryReplSet } = (await import(pathToFileURL(found).href)) as {
    MongoMemoryReplSet: { create(options: { replSet: { count: number } }): Promise<TestDatabase> }
  }
  return MongoMemoryReplSet.create({ replSet: { count: 1 } })
}

/** The demo data the end-to-end suite signs into, written by the source seed. */
async function seed(uri: string): Promise<string | undefined> {
  const proc = Bun.spawn([process.execPath, join(REPO_ROOT, 'packages', 'tests', 'src', 'helpers', 'seed.ts')], {
    cwd: REPO_ROOT,
    env: { ...process.env, MONGODB_URI: uri },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => proc.kill(), 240_000)
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  clearTimeout(timer)
  return code === 0 ? undefined : said(out + err) || `the seed ended with code ${code}`
}

const yes = (value: boolean | undefined) => (value === undefined ? 'not reached' : value ? 'yes' : 'no')

function report(build: { seconds: number; error?: string }, forms: { form: Form; answers: Answers }[]): string {
  const row = (label: string, cell: (answers: Answers) => string) => `| ${label} | ${forms.map(f => cell(f.answers)).join(' | ')} |`
  const git = Bun.spawnSync(['git', 'rev-parse', '--short=12', 'HEAD'], { cwd: REPO_ROOT }).stdout.toString().trim()
  const os = existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] : undefined
  const lines = [
    `## Compile spike: \`bun build --compile --target=${TARGET}\``,
    '',
    build.error ? `The executable was NOT built (${build.seconds.toFixed(1)} s):` : `The executable was built in ${build.seconds.toFixed(1)} s.`,
    ...(build.error ? ['', '```', build.error, '```'] : []),
    '',
    `| | ${forms.map(f => f.form.title).join(' | ')} |`,
    `|---|${forms.map(() => '---').join('|')}|`,
    `| Size | ${forms.map(f => f.form.size).join(' | ')} |`,
    row('Refuses production without its signing secret', a => yes(a.refuses)),
    row('Boots: the health route answers', a => (a.startsMs.length ? 'yes' : yes(a.refuses ? false : undefined))),
    row(`Start time, ${STARTS} starts in a row`, a => (a.startsMs.length ? `${a.startsMs.join(', ')} ms` : 'not reached')),
    row('Serves the web app', a => yes(a.serves)),
    row('Signs in', a => yes(a.signsIn)),
    row('Prints an invoice', a => a.prints ?? (a.signsIn ? 'no' : 'not reached')),
    row('Stopped at', a => a.stoppedAt ?? 'nowhere: it did all of it'),
    '',
    'A start is the time from the process being started to the first 200 of `/api/health`. Both forms serve the same web app from the',
    "package's `ui/`, print with the same browser and use the same database: none of the three is inside either form.",
    '',
    `Bun ${Bun.version} (${Bun.revision.slice(0, 8)}), commit ${git}, ${os ?? process.platform} ${process.arch}.`,
  ]
  for (const { form, answers } of forms) {
    if (answers.said) lines.push('', `What ${form.title} said last:`, '', '```', answers.said, '```')
  }
  return lines.join('\n')
}

async function main(): Promise<number> {
  if (!existsSync(join(PKG, MANIFEST))) {
    console.error(`${PKG} is no server package (no ${MANIFEST}). Run \`bun run build:web\` and \`bun run build:server\` first.`)
    return 2
  }
  const manifest = JSON.parse(readFileSync(join(PKG, MANIFEST), 'utf8')) as ServerManifest
  const weigh = (prefix: string) => manifest.files.filter(f => f.path.startsWith(prefix)).reduce((sum, f) => sum + f.size, 0)

  const build = compile()
  console.log(build.error ? `bun build --compile failed:\n${build.error}` : `Compiled ${EXE} in ${build.seconds.toFixed(1)} s`)

  const empty = mkdtempSync(join(tmpdir(), 'lgr-compile-spike-'))
  let database: TestDatabase | undefined
  try {
    database = await startDatabase()
    const uri = database.getUri('lgr_compile_spike')
    const seedError = await seed(uri)
    if (seedError) {
      console.error(`The seed failed, so nothing was asked:\n${seedError}`)
      return 2
    }

    const shipped: Form = {
      title: 'the package under its runtime (what ships)',
      command: [process.execPath, join(PKG, manifest.entries.server!)],
      cwd: PKG,
      size: `${mb(statSync(process.execPath).size)} runtime + ${mb(weigh('app/'))} bundle`,
    }
    const compiled: Form = {
      title: 'compiled, one executable',
      command: [EXE],
      cwd: empty,
      size: build.error ? 'not built' : mb(statSync(EXE).size),
    }
    const forms = [{ form: shipped, answers: await ask(shipped, uri) }]
    forms.push({ form: compiled, answers: build.error ? { startsMs: [], stoppedAt: 'the build' } : await ask(compiled, uri) })

    const text = report(build, forms)
    console.log(`\n${text}\n`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
    return forms.every(f => !f.answers.stoppedAt) ? 0 : 1
  } finally {
    await database?.stop()
    if (empty.startsWith(tmpdir()) && empty.includes('lgr-compile-spike-')) rmSync(empty, { recursive: true, force: true })
  }
}

// The exit comes after the cleanup above has run: `process.exit` inside it would skip a `finally`.
process.exit(await main())
