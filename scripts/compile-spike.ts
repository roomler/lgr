#!/usr/bin/env bun
/**
 * `bun --env-file=.env.test scripts/compile-spike.ts [--package dist/lgr-server] [--target bun-linux-x64-baseline] [--starts 3]`
 *
 * The spike of FR-20 plan step P0b-9: does the server, compiled into ONE executable by
 * `bun build --compile`, boot and print?
 *
 * It compiles the server's source entry with the package's own build options, starts the executable
 * from an EMPTY directory against a seeded test database, and asks it, as a plain API with its
 * migrations off, to refuse production without its signing secret, then for its health route, the
 * web app, a sign-in and one printed invoice. A master's own start (the supervisor starts the API
 * with the master role and its migrations on) is not asked. The same questions go to the package
 * under the runner's Bun, so the numbers have something to stand against. In CI that Bun is the
 * release the package pins (`.bun-version`); a package carries the x64 baseline build of it, which
 * this script does not fetch.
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
 * boots and prints, its size and start times, or the stage it stopped at and what it said there;
 * and, when the spike itself got no further (no package, a database that did not start, a seed that
 * failed, anything that threw), where that was. Every request and the build give up after a while,
 * so none of them can hold it until the job's time limit ends it with no summary at all.
 * Exit 0 only when both forms did all of it: a reference that fails makes the comparison worthless.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ENTRIES, MANIFEST, REPO_ROOT, serverBuildOptions, type ManifestFile, type ServerManifest } from './lib/server-package.ts'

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
  /** Both pipes read to their end. */
  drained: Promise<void>
}

/** What the build of the executable came to. */
interface Build {
  seconds: number
  error?: string
}

/** Where the spike itself stopped, outside either form's questions. */
interface SpikeStop {
  at: string
  said?: string
}

/** The part of mongodb-memory-server this file uses. */
interface TestDatabase {
  getUri(otherDb?: string): string
  stop(): Promise<boolean>
}

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64')
const said = (text: string) => text.trim().split('\n').slice(-25).join('\n')
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length

// How long each request may take before it gives up: one that never settles ends as where the spike
// stopped, never in the job's time limit. A poll of the health route, a page or a sign-in, a print,
// and the build of the executable.
const POLL_MS = 5_000
const ANSWER_MS = 30_000
const PRINT_MS = 120_000
const BUILD_MS = 600_000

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
  const drained = Promise.all([keep(proc.stdout as ReadableStream<Uint8Array>), keep(proc.stderr as ReadableStream<Uint8Array>)])
    .then(() => undefined, () => undefined)
  return { proc, startedAt, said: () => text, drained }
}

/**
 * What an ENDED process wrote, read to the end first, as `server-package.flow.test.ts` reads it: the
 * exit can come before the readers have the last of it. At most 5 s, so a pipe something else still
 * holds open cannot keep the spike from its summary.
 */
async function lastWords(running: Running): Promise<string> {
  await Promise.race([running.drained, Bun.sleep(5_000)])
  return running.said()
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
    const up = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(POLL_MS) }).then(r => r.status === 200, () => false)
    if (up) return Math.round(performance.now() - running.startedAt)
    if (running.proc.exitCode !== null || performance.now() > deadline) return null
    await Bun.sleep(25)
  }
}

/** The web app, a sign-in and one printed invoice. Returns where it stopped, or nothing. */
async function firstQuestions(port: number, answers: Answers): Promise<string | undefined> {
  const base = `http://127.0.0.1:${port}`
  const shell = await fetch(`${base}/inventory/products`, { signal: AbortSignal.timeout(ANSWER_MS) })
  if (shell.status !== 200) return `the web app: its page answered ${shell.status}`
  const asset = (await shell.text()).match(/\/ui\/[^"']+\.js/)?.[0]
  if (!asset) return 'the web app: its page names no script'
  const script = await fetch(`${base}${asset}`, { signal: AbortSignal.timeout(ANSWER_MS) })
  if (script.status !== 200) return `the web app: ${asset} answered ${script.status}`
  answers.serves = true

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orgSlug: 'acme-corp', username: 'admin', password: 'test123' }),
    signal: AbortSignal.timeout(ANSWER_MS),
  })
  if (login.status !== 200) return `the sign-in answered ${login.status}`
  const { token, org } = (await login.json()) as { token: string; org: { id: string } }
  answers.signsIn = true

  const auth = { authorization: `Bearer ${token}` }
  const listed = await fetch(`${base}/api/org/${org.id}/invoices?page=1&size=1`, { headers: auth, signal: AbortSignal.timeout(ANSWER_MS) })
  if (listed.status !== 200) return `the invoice list answered ${listed.status}`
  const invoice = ((await listed.json()) as { invoices: { _id: string }[] }).invoices[0]
  if (!invoice) return 'the seeded organisation has no invoice to print'
  const pdf = await fetch(`${base}/api/org/${org.id}/invoicing/export/${invoice._id}?format=pdf`, { headers: auth, signal: AbortSignal.timeout(PRINT_MS) })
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
  const bareSaid = await lastWords(bare)
  answers.refuses = ended !== null && ended !== 0 && bareSaid.includes('JWT_SECRET is not set')
  if (!answers.refuses) {
    answers.stoppedAt = `the production guard: without its signing secret it ${ended === null ? 'was still running after 60 s' : `ended with code ${ended}`}`
    answers.said = said(bareSaid)
    return answers
  }

  for (let n = 1; n <= STARTS; n++) {
    const port = freePort()
    const running = start(form, serverEnv(port, uri))
    try {
      const ms = await untilHealthy(running, port)
      if (ms === null) {
        const code = running.proc.exitCode
        answers.stoppedAt = `start ${n}: the health route never answered (${code === null ? 'still running after 90 s' : `it ended with code ${code}`})`
        answers.said = said(code === null ? running.said() : await lastWords(running))
        return answers
      }
      answers.startsMs.push(ms)
      if (n > 1) continue
      // A request that failed or gave up, named by how far the questions had got.
      const stopped = await firstQuestions(port, answers).catch((error: unknown) =>
        `a request ${answers.signsIn ? 'after the sign-in' : answers.serves ? 'of the sign-in' : 'of the web app'} failed: ${String(error)}`)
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

function compile(): Build {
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
  // A target other than the runner's own runtime is downloaded first, and a download can hang.
  const built = Bun.spawnSync([process.execPath, 'build', '--compile', `--target=${TARGET}`, entry, '--outfile', EXE, ...flags], {
    cwd: REPO_ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: BUILD_MS,
  })
  const seconds = (performance.now() - started) / 1000
  if (built.exitCode === 0 && existsSync(EXE)) return { seconds }
  const output = said(built.stdout.toString() + built.stderr.toString())
  if (built.exitedDueToTimeout) return { seconds, error: `bun build did not end within ${BUILD_MS / 60_000} minutes${output ? `:\n${output}` : ''}` }
  return { seconds, error: output || `bun build ended with code ${built.exitCode}` }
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

/**
 * The summary: the build, then a table with a column per form asked, then where the spike itself
 * stopped, if it did. `build` is missing when it stopped before the build, `forms` short when it
 * stopped before asking one, `beside` when it never read the package.
 */
function report(build: Build | undefined, forms: { form: Form; answers: Answers }[], beside: string | undefined, spikeStop: SpikeStop | undefined): string {
  const row = (label: string, cell: (answers: Answers) => string) => `| ${label} | ${forms.map(f => cell(f.answers)).join(' | ')} |`
  const git = Bun.spawnSync(['git', 'rev-parse', '--short=12', 'HEAD'], { cwd: REPO_ROOT }).stdout.toString().trim()
  const os = existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] : undefined
  const lines = [
    `## Compile spike: \`bun build --compile --target=${TARGET}\``,
    '',
    !build
      ? 'Nothing was compiled: the spike stopped before the build.'
      : build.error ? `The executable was NOT built (${build.seconds.toFixed(1)} s):` : `The executable was built in ${build.seconds.toFixed(1)} s.`,
    ...(build?.error ? ['', '```', build.error, '```'] : []),
  ]
  if (forms.length) {
    lines.push(
      '',
      `| | ${forms.map(f => f.form.title).join(' | ')} |`,
      `|---|${forms.map(() => '---').join('|')}|`,
      `| Size | ${forms.map(f => f.form.size).join(' | ')} |`,
      row('Refuses production without its signing secret', a => yes(a.refuses)),
      row('Boots: the health route answers', a => (a.startsMs.length ? 'yes' : yes(a.refuses ? false : undefined))),
      row(`Start time, ${STARTS} starts in a row`, a => (a.startsMs.length ? `${a.startsMs.join(', ')} ms (mean ${Math.round(mean(a.startsMs))})` : 'not reached')),
      row('Serves the web app', a => yes(a.serves)),
      row('Signs in', a => yes(a.signsIn)),
      row('Prints an invoice', a => a.prints ?? (a.signsIn ? 'no' : 'not reached')),
      row('Stopped at', a => a.stoppedAt ?? 'nowhere: it did all of it'),
      '',
    )
    if (beside) lines.push(beside, '')
    if (forms.length === 2 && forms.every(f => f.answers.startsMs.length === STARTS)) {
      lines.push(`The means of the starts differ by ${Math.round(Math.abs(mean(forms[0]!.answers.startsMs) - mean(forms[1]!.answers.startsMs)))} ms.`, '')
    }
    lines.push(
      'A start is the time from the process being started to the first 200 of `/api/health`. Both forms serve the same web app from the',
      "package's `ui/`, print with the same browser and use the same database: none of the three is inside either form. The package runs",
      "under the runner's Bun (its release is on the last line); a package carries the x64 baseline build of the release it pins.",
    )
  }
  if (spikeStop) lines.push('', `The spike stopped at ${spikeStop.at}.`, ...(spikeStop.said ? ['', '```', spikeStop.said, '```'] : []))
  lines.push('', `Bun ${Bun.version} (${Bun.revision.slice(0, 8)}), commit ${git}, ${os ?? process.platform} ${process.arch}.`)
  for (const { form, answers } of forms) {
    if (answers.said) lines.push('', `What ${form.title} said last:`, '', '```', answers.said, '```')
  }
  return lines.join('\n')
}

/** The summary, in the log and, under GitHub Actions, as the job's own. */
function publish(text: string): void {
  console.log(`\n${text}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

async function main(): Promise<number> {
  // What the summary is made of, filled in as the spike gets on. Every way out writes it (`finally`).
  let build: Build | undefined
  const forms: { form: Form; answers: Answers }[] = []
  let beside: string | undefined
  let spikeStop: SpikeStop | undefined
  let stage = 'the package'
  let empty: string | undefined
  let database: TestDatabase | undefined
  try {
    if (!existsSync(join(PKG, MANIFEST))) {
      spikeStop = { at: `the package: ${PKG} has no ${MANIFEST} (\`bun run build:web\`, then \`bun run build:server\`, make one)` }
      return 2
    }
    const manifest = JSON.parse(readFileSync(join(PKG, MANIFEST), 'utf8')) as ServerManifest
    const weigh = (files: ManifestFile[]) => files.reduce((sum, f) => sum + f.size, 0)
    const app = manifest.files.filter(f => f.path.startsWith('app/'))
    const entry = (name: string) => app.filter(f => f.path === manifest.entries[name])
    const scripts = app.filter(f => f.path.startsWith('app/scripts/'))
    const more = app.filter(f => !scripts.includes(f) && !Object.values(manifest.entries).includes(f.path))
    // Like with like: the executable carries the server entry only, and what else `app/` holds stands
    // beside either form, inside neither size.
    const serverEntry = weigh(entry('server'))
    beside = `Beside either form stands the rest of the package's \`app/\`: ${mb(weigh(app) - serverEntry)} (the migrate entry ${mb(weigh(entry('migrate')))}, `
      + `${manifest.scripts.length} scripts ${mb(weigh(scripts))}, ${more.length} more ${more.length === 1 ? 'file' : 'files'} ${mb(weigh(more))}).`

    stage = 'the build'
    build = compile()
    console.log(build.error ? `bun build --compile failed:\n${build.error}` : `Compiled ${EXE} in ${build.seconds.toFixed(1)} s`)

    stage = 'the test database'
    database = await startDatabase()
    const uri = database.getUri('lgr_compile_spike')
    stage = 'the seed'
    const seedError = await seed(uri)
    if (seedError) {
      spikeStop = { at: 'the seed, so neither form was asked', said: seedError }
      return 2
    }

    stage = 'the forms'
    const runtime = statSync(process.execPath).size
    const shipped: Form = {
      title: "the package under the runner's Bun",
      command: [process.execPath, join(PKG, manifest.entries.server!)],
      cwd: PKG,
      size: `${mb(runtime)} runtime + ${mb(serverEntry)} server entry = ${mb(runtime + serverEntry)}`,
    }
    empty = mkdtempSync(join(tmpdir(), 'lgr-compile-spike-'))
    const compiled: Form = {
      title: 'compiled, one executable',
      command: [EXE],
      cwd: empty,
      size: build.error ? 'not built' : mb(statSync(EXE).size),
    }
    stage = `the questions to ${shipped.title}`
    forms.push({ form: shipped, answers: await ask(shipped, uri) })
    stage = `the questions to ${compiled.title}`
    forms.push({ form: compiled, answers: build.error ? { startsMs: [], stoppedAt: 'the build' } : await ask(compiled, uri) })
    return forms.every(f => !f.answers.stoppedAt) ? 0 : 1
  } catch (error) {
    spikeStop = { at: `${stage}, which threw`, said: said(error instanceof Error ? (error.stack ?? error.message) : String(error)) }
    return 2
  } finally {
    publish(report(build, forms, beside, spikeStop))
    await database?.stop()
    if (empty?.startsWith(tmpdir()) && empty.includes('lgr-compile-spike-')) rmSync(empty, { recursive: true, force: true })
  }
}

// The exit comes after the cleanup above has run: `process.exit` inside it would skip a `finally`.
process.exit(await main())
