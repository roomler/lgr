import { describe, it, expect, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

/**
 * FR-20 B03: a deploy makes two images under one tag, and the overlay names three.
 *
 *   lgr      what production serves: the server package (the Dockerfile's `runtime` target)
 *   lgr-ops  the workspace, for the scheduled jobs and the scripts pod (`ops`)
 *   …-ocr    the OCR sidecar, which this never touches
 *
 * What is held here:
 *   - both images are built from the same commit and the same arguments, verified by their own
 *     labels before anything is pushed, and pushed under ONE tag;
 *   - a bump rewrites the matching entry and no other line of the overlay;
 *   - a rollback (`--tag <previous>`) moves the server at once and the workspace image only where
 *     that tag has one, and its `--dry-run` prints exactly that and writes nothing;
 *   - a deploy of a package image is refused before it builds while the overlay has no place for
 *     the workspace image, so the jobs are never left on an image they cannot run from.
 *
 * Read as text first, then run end to end in a throwaway pair of repositories with `docker`,
 * `kubectl` and `curl` stubbed: no host, registry or cluster is touched.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const SCRIPT = readFileSync(join(ROOT, 'scripts', 'deploy-prod.sh'), 'utf8').replace(/\r\n/g, '\n')
const code = SCRIPT.split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n')
const PRUNE = readFileSync(join(ROOT, 'scripts', 'prune-docker-tags.sh'), 'utf8').replace(/\r\n/g, '\n')
/** The registry the script pushes to, read from it: written nowhere else in this file. */
const REG = SCRIPT.match(/^REGISTRY="([^"]+)"$/m)?.[1] ?? ''

describe('deploy-prod.sh builds the server image and the workspace image as one', () => {
  it('names the three images of the overlay, the workspace one by the name of its repository', () => {
    expect(REG).not.toBe('')
    expect(code).toContain('APP_IMAGE_NAME="lgr"')
    expect(code).toContain('OPS_IMAGE_NAME="lgr-ops"')
    expect(code).toContain('OCR_IMAGE_NAME="$REGISTRY/lgr-ocr"')
  })

  it('builds both targets by name with the same arguments, the commit among them, and gives the second the first one\'s tag', () => {
    expect(code).toContain('BUILD_ARGS=(--build-arg "OS_REFRESH=$(date +%Y-%m)" --build-arg "LGR_COMMIT=$COMMIT" --build-arg "LGR_COMMIT_DATE=$COMMIT_DATE" --build-arg LGR_COMMIT_DIRTY=false)')
    const runtime = code.indexOf('build_and_push lgr Dockerfile --target runtime "${BUILD_ARGS[@]}"; APP_TAG="$BUILT_TAG"')
    const takes = code.indexOf('TAG_AS="$APP_TAG"')
    const ops = code.indexOf('build_and_push lgr-ops Dockerfile --target ops "${BUILD_ARGS[@]}"')
    expect(runtime).toBeGreaterThan(-1)
    expect(takes).toBeGreaterThan(runtime)
    expect(ops).toBeGreaterThan(takes)
    // The commit is the checkout's HEAD, whole: what the package's manifest and the labels carry.
    expect(code).toContain('COMMIT="$(git -C "$SRC" rev-parse HEAD)"')
    expect(code).toContain('COMMIT_DATE="$(git -C "$SRC" log -1 --format=%cI)"')
  })

  it('reads what it built from the image\'s own labels before it tags or pushes anything', () => {
    const body = code.slice(code.indexOf('build_and_push() {'), code.indexOf('if [[ $DO_BUILD == 1 ]]; then\n  log "Pruning'))
    const verified = body.indexOf('verify_built "$name" "$tmp"')
    expect(verified).toBeGreaterThan(-1)
    for (const after of ['docker tag "$tmp"', 'docker push "$repo:$BUILT_TAG"']) expect(body.indexOf(after)).toBeGreaterThan(verified)
    expect(code).toContain('case "$1" in lgr) want=runtime ;; lgr-ops) want=ops ;; *) return 0 ;; esac')
  })

  it('keeps the commit subject other tools read, and the one tag check for every entry', () => {
    expect(code).toContain('commit -m "chore(k8s): bump lgr to ${APP_TAG:-$OCR_TAG} ($SHA)" -- "$KUSTOMIZATION"')
    expect(code).toContain(`TAG_RE='v[0-9]{8}-[0-9a-f]{12}'`)
    expect(code).toContain(`grep -qvE "^[[:space:]]*newTag: $TAG_RE\\$"`)
  })

  it('reads the running SUPTO version from the package the pod serves, then from a workspace image', () => {
    const gate = code.slice(code.indexOf('running_supto() {'), code.indexOf('supto_gate() {'))
    const pkg = gate.indexOf(`cat /app/package/server-manifest.json 2>/dev/null | jq -r '.supto // empty'`)
    const workspace = gate.indexOf(`cat /app/packages/config/src/supto.json 2>/dev/null | jq -r '.version // empty'`)
    expect(pkg).toBeGreaterThan(-1)
    expect(workspace).toBeGreaterThan(pkg)
    expect(code).toContain('running="${SUPTO_RUNNING:-$(running_supto)}"')
  })

  it('prunes both repositories by the same rule', () => {
    expect(PRUNE).toContain('REPOS=("$REPO" "$REPO-ops")')
    expect(PRUNE).toContain('for repo in "${REPOS[@]}"; do')
    expect(PRUNE).toContain('docker rmi "$repo:$t"')
    expect(PRUNE.match(/^REPO="([^"]+)"$/m)?.[1]).toBe(`${REG}/lgr`)
  })
})

// ── End to end, in a throwaway pair of repositories ──────────────────────────
const bash = Bun.which('bash')
const runnable = process.platform !== 'win32' && !!bash && !!Bun.which('git') && !!Bun.which('jq')
const BOX = mkdtempSync(join(tmpdir(), 'lgr-b03-deploy-'))
afterAll(() => rmSync(BOX, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString()
}

/** BuildKit's plain progress for the server image. The `builder` stage's apt-get comes FIRST and is not the OS layer. */
const BUILD_LOG = [
  '#4 [builder 1/1] RUN apt-get update && apt-get install -y --no-install-recommends git   && rm -rf /var/lib/apt/lists/*',
  '#4 DONE 9.9s',
  '#5 [base 2/2] RUN echo "OS packages as of 2026-12"   && apt-get update && apt-get install -y --no-install-recommends     ca-certificates',
  '#5 CACHED',
  '#9 [deps 3/3] RUN bun install --frozen-lockfile',
  '#9 CACHED',
  '#12 [web 2/2] RUN cd /app/packages/web && bun run build && cd /app && bun scripts/check-web-bundle.ts',
  '#12 DONE 31.2s',
  '#14 [pdf 3/3] RUN bun scripts/fetch-pdf-browser.ts --platform linux --out /pdf --cache "$PUPPETEER_CACHE_DIR"',
  '#14 CACHED',
  '#17 [package 3/3] RUN bun run build:server && bun run check:package',
  '#17 DONE 11.0s',
]

const DOCKER = `#!/usr/bin/env bash
# What deploy-prod.sh asks of docker, answered from files under $STUB.
echo "docker $*" >> "$STUB/calls"
case "$1" in
  info) if [[ "\${2:-}" == -f ]]; then echo /; fi ;;
  build)
    target="" commit="" prev=""
    for a in "$@"; do
      [[ "$prev" == --target ]] && target="$a"
      [[ "$a" == LGR_COMMIT=* ]] && commit="\${a#LGR_COMMIT=}"
      prev="$a"
    done
    echo "\${STUB_BUILT_TARGET:-$target}" > "$STUB/built-target"
    echo "\${STUB_BUILT_COMMIT:-$commit}" > "$STUB/built-commit"
    cat "$STUB/build-log" ;;
  images) if [[ "\${2:-}" == -q ]]; then echo 0123456789abcdef; fi ;;
  inspect)
    case "$*" in
      *lgr.target*) cat "$STUB/built-target" ;;
      *lgr.commit*) cat "$STUB/built-commit" ;;
    esac ;;
  push) echo "$2" >> "$STUB/registry" ;;
  manifest) grep -qxF -- "$3" "$STUB/registry"; exit $? ;;
esac
exit 0
`
const KUBECTL = `#!/usr/bin/env bash
# The cluster follows git at once: a Deployment's images are whatever the overlay names.
echo "kubectl $*" >> "$STUB/calls"
case "$*" in
  *"get deploy "*jsonpath*) cat "$LGR_DEPLOY/k8s/overlays/prod/kustomization.yaml" ;;
  *"get pod "*) echo 127.0.0.1 ;;
esac
exit 0
`
const CURL = `#!/usr/bin/env bash
echo "curl \${@: -1}" >> "$STUB/calls"
if [[ "\${@: -1}" == *__smoke_unknown_route__* ]]; then printf 404; else printf 200; fi
`

interface Overlay { app: string, ops?: { name: string, tag: string }, ocr: string, env?: string }
/** The production overlay's shape: a comment between an entry's lines, and other `value:` lines after the tag's. */
const overlayText = (o: Overlay) => [
  'apiVersion: kustomize.config.k8s.io/v1beta1',
  'kind: Kustomization',
  'images:',
  '  - name: lgr',
  `    newName: ${REG}/lgr`,
  '    # Two places, one value: LGR_IMAGE_TAG in the patch below follows this tag.',
  `    newTag: ${o.app}`,
  ...(o.ops ? ['  - name: lgr-ops', `    newName: ${o.ops.name}`, `    newTag: ${o.ops.tag}`] : []),
  `  - name: ${REG}/lgr-ocr`,
  `    newTag: ${o.ocr}`,
  'patches:',
  '  - target:',
  '      kind: ConfigMap',
  '      name: lgr-config',
  '    patch: |-',
  '      - op: add',
  '        path: /data/LGR_IMAGE_TAG',
  `        value: ${o.env ?? o.app}`,
  '  - target:',
  '      kind: Deployment',
  '    patch: |-',
  '      - op: add',
  '        path: /spec/template/spec/affinity',
  '        value:',
  '          nodeAffinity: {}',
  '',
].join('\n')

function setup() {
  const bin = join(BOX, 'bin'), tmp = join(BOX, 'tmp'), stub = join(BOX, 'stub'), src = join(BOX, 'src'), deploy = join(BOX, 'deploy'), origin = join(BOX, 'origin.git')
  for (const d of [bin, tmp, stub, join(src, 'packages', 'config', 'src'), join(src, 'scripts'), join(deploy, 'k8s', 'overlays', 'prod')]) mkdirSync(d, { recursive: true })
  for (const [name, text] of [['docker', DOCKER], ['kubectl', KUBECTL], ['curl', CURL]] as const) {
    writeFileSync(join(bin, name), text)
    chmodSync(join(bin, name), 0o755)
  }
  // An LF copy: a Windows checkout holds the script with CRLF, which no bash reads.
  const script = join(BOX, 'deploy-prod.sh')
  writeFileSync(script, SCRIPT)
  writeFileSync(join(stub, 'build-log'), BUILD_LOG.join('\n') + '\n')

  git(BOX, 'init', '-q', '-b', 'master', src)
  writeFileSync(join(src, 'packages', 'config', 'src', 'supto.json'), '{"version":"1","declared":[]}\n')
  writeFileSync(join(src, 'packages', 'config', 'src', 'build-kind.json'), '{"testKeys":false}\n')
  writeFileSync(join(src, 'Dockerfile'), 'FROM scratch\n')
  writeFileSync(join(src, 'scripts', 'prune-docker-tags.sh'), '#!/usr/bin/env bash\necho "PRUNE $0"\n')
  chmodSync(join(src, 'scripts', 'prune-docker-tags.sh'), 0o755)
  git(src, 'add', '-A'); git(src, 'commit', '-qm', 'init')

  git(BOX, 'init', '-q', '--bare', '-b', 'master', origin)
  git(BOX, 'init', '-q', '-b', 'master', deploy)
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(deploy, 'config', k, v)
  git(deploy, 'remote', 'add', 'origin', origin)
  return { bin, tmp, stub, src, deploy, origin, script, file: join(deploy, 'k8s', 'overlays', 'prod', 'kustomization.yaml') }
}
type Env = ReturnType<typeof setup>

/** Puts the overlay and the registry in a known state, committed and pushed, with no call recorded. */
function given(env: Env, overlay: Overlay, registry: string[]) {
  writeFileSync(env.file, overlayText(overlay))
  git(env.deploy, 'add', '-A')
  git(env.deploy, 'commit', '-q', '--allow-empty', '-m', 'state')
  git(env.deploy, 'push', '-q', '--force', 'origin', 'master')
  writeFileSync(join(env.stub, 'registry'), registry.map(r => `${r}\n`).join(''))
  writeFileSync(join(env.stub, 'calls'), '')
}

function deployRun(env: Env, flags: string[], extra: Record<string, string> = {}) {
  // Both streams as one, in the order the script wrote them: what a person reads in its log.
  const r = Bun.spawnSync([bash!, '-c', 'exec "$BASH" "$0" "$@" 2>&1', env.script, '--no-pull', ...flags], {
    env: { ...process.env, PATH: `${env.bin}${delimiter}${process.env.PATH}`, TMPDIR: env.tmp, LGR_SRC: env.src, LGR_DEPLOY: env.deploy, STUB: env.stub, ...extra },
  })
  // The colours of the script's own lines are no part of what it says.
  const out = r.stdout.toString().replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')
  return { code: r.exitCode, out, calls: readFileSync(join(env.stub, 'calls'), 'utf8').split('\n').filter(Boolean) }
}

/** What the overlay says of each image now, and the tag its config map carries. */
function overlayNow(env: Env) {
  const text = readFileSync(env.file, 'utf8')
  const entry = (name: string) => {
    const block = text.split(/\n(?=  - name: )/).find(b => b.startsWith(`  - name: ${name}\n`) || b.includes(`\n  - name: ${name}\n`)) ?? ''
    const own = block.slice(block.indexOf(`  - name: ${name}\n`)).split('\npatches:')[0]
    return { name: own.match(/newName: (\S+)/)?.[1], tag: own.match(/newTag: (\S+)/)?.[1] }
  }
  return { app: entry('lgr'), ops: entry('lgr-ops'), ocr: entry(`${REG}/lgr-ocr`), env: text.match(/LGR_IMAGE_TAG\n\s+value: (\S+)/)?.[1], text }
}

const T0 = 'v20261130-000000000000'   // an image from before the package: the workspace itself
const T1 = 'v20261206-111111111111'   // a package image, with its workspace image
const T2 = 'v20261207-222222222222'   // the next one
const OCR = 'v20261026-cccccccccccc'

describe.skipIf(!runnable)('deploy-prod.sh end to end: two images, three entries (FR-20 B03)', () => {
  const env = runnable ? setup() : (null as never)
  const head = () => git(env.src, 'rev-parse', 'HEAD').trim()
  const subject = (repo: string) => git(repo, 'log', '-1', '--format=%s').trim()

  it('the first deploy of a package image builds both, pushes them under one tag and moves the workspace entry to its own repository', () => {
    // The state the deploy repository's change leaves: the workspace entry on the server's own image.
    given(env, { app: T0, ops: { name: `${REG}/lgr`, tag: T0 }, ocr: OCR }, [`${REG}/lgr:${T0}`])
    const r = deployRun(env, [])
    expect({ code: r.code, failed: r.out.includes('DEPLOY_FAILED') }).toEqual({ code: 0, failed: false })
    const tag = r.out.match(/App image tag: (v\d{8}-[0-9a-f]{12})/)?.[1] ?? ''
    expect(tag).toMatch(/^v\d{8}-0123456789ab$/)
    expect(r.out).toContain(`DEPLOY_DONE ${head().slice(0, 7)}`)
    expect(r.out).toContain(` ${tag}\n`)

    // Two builds of the same context with the same arguments, each naming its target.
    const builds = r.calls.filter(c => c.startsWith('docker build '))
    expect(builds).toHaveLength(2)
    expect(builds[0]).toContain(' --target runtime ')
    expect(builds[1]).toContain(' --target ops ')
    const without = (c: string) => c.replace(/ --target \S+/, '').replace(/ -t \S+/, '')
    expect(without(builds[0])).toBe(without(builds[1]))
    for (const arg of [`--build-arg LGR_COMMIT=${head()}`, '--build-arg LGR_COMMIT_DATE=', '--build-arg LGR_COMMIT_DIRTY=false', '--build-arg OS_REFRESH=']) expect(builds[0]).toContain(arg)

    // One tag, two repositories.
    expect(r.calls.filter(c => c.startsWith('docker push '))).toEqual([
      `docker push ${REG}/lgr:${tag}`, `docker push ${REG}/lgr:latest`, `docker push ${REG}/lgr-ops:${tag}`, `docker push ${REG}/lgr-ops:latest`,
    ])

    // Each entry of the overlay: the server and its config map on the tag, the workspace on its own
    // repository and the same tag, the OCR sidecar where it was.
    const now = overlayNow(env)
    expect(now.app).toEqual({ name: `${REG}/lgr`, tag })
    expect(now.env).toBe(tag)
    expect(now.ops).toEqual({ name: `${REG}/lgr-ops`, tag })
    expect(now.ocr).toEqual({ name: undefined, tag: OCR })
    // Nothing else moved: the same file with those four values put back is the file it started as.
    expect(now.text.replaceAll(tag, T0).replace(`${REG}/lgr-ops\n`, `${REG}/lgr\n`)).toBe(overlayText({ app: T0, ops: { name: `${REG}/lgr`, tag: T0 }, ocr: OCR }))

    expect(subject(env.deploy)).toBe(`chore(k8s): bump lgr to ${tag} (${head().slice(0, 7)})`)
    expect(git(env.origin, 'rev-parse', 'master').trim()).toBe(git(env.deploy, 'rev-parse', 'HEAD').trim())

    // The server first, its smoke checks, and only then the pod nothing is served from.
    const waited = (dep: string) => r.out.indexOf(`Waiting for ${dep} to pick up ${tag}`)
    expect(waited('lgr')).toBeGreaterThan(-1)
    expect(r.out.indexOf('/api/__smoke_unknown_route__')).toBeGreaterThan(waited('lgr'))
    expect(waited('lgr-ops')).toBeGreaterThan(r.out.indexOf('/api/__smoke_unknown_route__'))
    // The OS layer is read in its own stage: the `builder` stage's apt-get was rebuilt and is not it.
    expect(r.out).toMatch(/DEPLOY_TIMING total=\d+s .*build-lgr=\d+s push-lgr=\d+s build-lgr-ops=\d+s push-lgr-ops=\d+s .*rollout-ops=\d+s \| layers: os=reused deps=reused web=rebuilt pdf=reused /)
  })

  it('a --dry-run of a rollback prints what it would do, entry by entry, and writes nothing', () => {
    // Production on a package image; the previous tag is from before the package and has no workspace image.
    given(env, { app: T1, ops: { name: `${REG}/lgr-ops`, tag: T1 }, ocr: OCR }, [`${REG}/lgr:${T0}`, `${REG}/lgr:${T1}`, `${REG}/lgr-ops:${T1}`])
    const before = readFileSync(env.file, 'utf8')
    const commit = git(env.deploy, 'rev-parse', 'HEAD')
    const r = deployRun(env, ['--tag', T0, '--dry-run'])
    // The evidence of the ticket's line, in the log of whoever runs this.
    console.log(`deploy-prod.sh --tag ${T0} --dry-run (production on ${T1}):\n${r.out.split('\n').filter(l => l.trim()).map(l => `  | ${l}`).join('\n')}`)
    expect(r.code).toBe(0)
    expect(r.out).toContain(`Server (deploy/lgr): ${REG}/lgr:${T1} -> ${REG}/lgr:${T0}`)
    expect(r.out).toContain(`DRY: bump lgr -> ${T0} in `)
    expect(r.out).toContain(`DRY: LGR_IMAGE_TAG -> ${T0} in `)
    expect(r.out).toContain(`Workspace (jobs, deploy/lgr-ops): STAYS on ${REG}/lgr-ops:${T1}. The registry has no ${REG}/lgr-ops:${T0}`)
    expect(r.out).not.toContain('bump lgr-ops')
    expect(r.out).toContain(`DRY: wait for lgr -> ${T0}`)
    expect(r.out).not.toContain('wait for lgr-ops')
    expect(r.out).toMatch(new RegExp(`DEPLOY_DONE [0-9a-f]+ ${T0}`))
    // It built nothing, pushed nothing, and only READ the registry and the cluster.
    expect(r.out).not.toContain('clean worktree')
    expect(r.calls.filter(c => /^docker (build|push|tag|rmi)\b/.test(c))).toEqual([])
    expect(r.calls.filter(c => c.startsWith('docker manifest inspect '))).toEqual([`docker manifest inspect ${REG}/lgr:${T0}`, `docker manifest inspect ${REG}/lgr-ops:${T0}`])
    expect(r.calls.filter(c => /^kubectl .*\b(patch|apply|delete|rollout|exec)\b/.test(c))).toEqual([])
    expect(readFileSync(env.file, 'utf8')).toBe(before)
    expect(git(env.deploy, 'rev-parse', 'HEAD')).toBe(commit)
    expect(git(env.deploy, 'status', '--porcelain')).toBe('')
  })

  it('a rollback to a package image takes its workspace image with it, in the dry run and for real', () => {
    given(env, { app: T2, ops: { name: `${REG}/lgr-ops`, tag: T2 }, ocr: OCR }, [`${REG}/lgr:${T1}`, `${REG}/lgr-ops:${T1}`, `${REG}/lgr:${T2}`, `${REG}/lgr-ops:${T2}`])
    const dry = deployRun(env, ['--tag', T1, '--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.out).toContain(`Server (deploy/lgr): ${REG}/lgr:${T2} -> ${REG}/lgr:${T1}`)
    expect(dry.out).toContain(`Workspace (jobs, deploy/lgr-ops): ${REG}/lgr-ops:${T2} -> ${REG}/lgr-ops:${T1}`)
    expect(dry.out).toContain(`DRY: bump lgr-ops -> ${T1} in `)
    expect(dry.out).toContain(`DRY: wait for lgr-ops -> ${T1}`)
    expect(overlayNow(env).app.tag).toBe(T2)

    const r = deployRun(env, ['--tag', T1])
    expect(r.code).toBe(0)
    const now = overlayNow(env)
    expect({ app: now.app.tag, env: now.env, ops: now.ops, ocr: now.ocr.tag }).toEqual({ app: T1, env: T1, ops: { name: `${REG}/lgr-ops`, tag: T1 }, ocr: OCR })
    expect(subject(env.deploy)).toBe(`chore(k8s): bump lgr to ${T1} (${head().slice(0, 7)})`)
    expect(r.calls.filter(c => /^docker (build|push)\b/.test(c))).toEqual([])
  })

  it('a rollback to an image from before the package moves the server alone, and the jobs keep the image they have', () => {
    given(env, { app: T1, ops: { name: `${REG}/lgr-ops`, tag: T1 }, ocr: OCR }, [`${REG}/lgr:${T0}`, `${REG}/lgr:${T1}`, `${REG}/lgr-ops:${T1}`])
    const r = deployRun(env, ['--tag', T0])
    expect(r.code).toBe(0)
    const now = overlayNow(env)
    expect({ app: now.app.tag, env: now.env, ops: now.ops, ocr: now.ocr.tag }).toEqual({ app: T0, env: T0, ops: { name: `${REG}/lgr-ops`, tag: T1 }, ocr: OCR })
    expect(r.out).toContain(`Waiting for lgr to pick up ${T0}`)
    expect(r.out).not.toContain('Waiting for lgr-ops')
    expect(r.out).toMatch(new RegExp(`DEPLOY_DONE [0-9a-f]+ ${T0}`))
  })

  it('refuses to build a package image while the overlay has no place for the workspace image, and says which change goes first', () => {
    given(env, { app: T0, ocr: OCR }, [`${REG}/lgr:${T0}`])
    const before = readFileSync(env.file, 'utf8')
    const r = deployRun(env, [])
    expect(r.code).toBe(1)
    expect(r.out).toContain(`the overlay names no 'lgr-ops' image`)
    expect(r.out).toContain('Nothing was built.')
    expect(r.out).toContain('DEPLOY_FAILED')
    expect(r.calls.filter(c => /^docker (build|push)\b/.test(c))).toEqual([])
    expect(readFileSync(env.file, 'utf8')).toBe(before)
    // A --tag of a package image is held at the bump for the same reason, with nothing changed.
    writeFileSync(join(env.stub, 'registry'), `${REG}/lgr:${T1}\n${REG}/lgr-ops:${T1}\n`)
    const held = deployRun(env, ['--tag', T1])
    expect(held.code).toBe(1)
    expect(held.out).toContain(`names no 'lgr-ops' image for the jobs and the scripts pod to run from`)
    expect(readFileSync(env.file, 'utf8')).toBe(before)
    // An overlay from before all this still takes a tag from before all this: a rollback is never held.
    const old = deployRun(env, ['--tag', 'v20261129-999999999999'])
    expect(old.code).toBe(0)
    expect(old.out).toContain('an image from before the package carries the workspace itself')
    expect(overlayNow(env).app.tag).toBe('v20261129-999999999999')
  })

  it('never pushes an image that is not the target it is about to be named as, or not the commit being deployed', () => {
    const state = () => given(env, { app: T0, ops: { name: `${REG}/lgr`, tag: T0 }, ocr: OCR }, [`${REG}/lgr:${T0}`])
    state()
    // A build that named no target makes the workspace started as a server.
    const wrong = deployRun(env, [], { STUB_BUILT_TARGET: 'source' })
    expect(wrong.code).toBe(1)
    expect(wrong.out).toContain(`is the Dockerfile's 'source' target, not 'runtime': nothing was pushed`)
    expect(wrong.calls.filter(c => /^docker (push|tag)\b/.test(c))).toEqual([])
    expect(overlayNow(env).app.tag).toBe(T0)

    state()
    const stale = deployRun(env, [], { STUB_BUILT_COMMIT: 'f'.repeat(40) })
    expect(stale.code).toBe(1)
    expect(stale.out).toContain(`says it was built from '${'f'.repeat(40)}', not from ${head()}: nothing was pushed`)
    expect(stale.calls.filter(c => /^docker (push|tag)\b/.test(c))).toEqual([])

    state()
    // An image without the labels (a Dockerfile from before them) is refused the same way.
    const bare = deployRun(env, [], { STUB_BUILT_TARGET: ' ' })
    expect(bare.code).toBe(1)
    expect(bare.out).toContain('nothing was pushed')
  })

  it('prints its whole header as help, the two images and the rollback rule among it', () => {
    const r = Bun.spawnSync([bash!, env.script, '--help'])
    const help = r.stdout.toString()
    expect(r.exitCode).toBe(0)
    for (const said of ['<registry>/lgr-ops:<tag>', '--tag v20260727-ba367670be89', 'the workspace image follows only where that tag', '--no-pull', 'DEPLOY_DONE <sha> <tag>']) expect(help).toContain(said)
    expect(help.trimEnd().split('\n').at(-1)).toMatch(/^# ─+$/)
    expect(existsSync(env.script)).toBe(true)
  })
})
