/**
 * CI's test shards, after they ran: did every test file run exactly once, and how long does each take?
 *
 *   bun scripts/ci-test-shards.ts <folder of the shards' timings> <times file>
 *
 * Each shard leaves the list of the files it ran and what each took (`bun test --update-timings`,
 * ci.yml's `test-shard`). This
 *
 * 1. fails when a test file of the checkout is in no shard's list, or in two. Each shard cuts the
 *    list of files for itself, so nothing else would notice borders that do not meet, or a shard
 *    missing from the matrix: every shard that did run is green;
 * 2. writes the times the next runs split by: a moving average, not the last run's own. A runner is
 *    up to 25 % faster or slower than another, and all the files of a shard carry their runner's
 *    speed, so one run's times say that a slow runner's files are long (#1722);
 * 3. says whether every shard, and this job, ran on one runner image (`one-image` in the step's
 *    output). Only then may the run leave the marker a later run of the same tree stands on (#1733).
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Times = Record<string, number>

/** What a new measurement weighs against the average so far: about the last seven runs count. */
export const NEW_WEIGHT = 0.25

/** What `bun test` takes for a test file. */
export const isTestFile = (path: string) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(path)

/** The files that did not run exactly once, and the ones a shard names that the checkout does not have. */
export function misplaced(tree: string[], shards: Times[]) {
  const ran = new Map<string, number>()
  for (const shard of shards) for (const file of Object.keys(shard)) ran.set(file, (ran.get(file) ?? 0) + 1)
  const known = new Set(tree)
  return {
    inNoShard: tree.filter(f => !ran.has(f)),
    inSeveral: [...ran].filter(([, n]) => n > 1).map(([f]) => f),
    unknown: [...ran.keys()].filter(f => !known.has(f)),
  }
}

/** The next times: a file's average moved towards what it took now. A new file starts at that, a removed one goes. */
export function nextTimes(before: Times, shards: Times[]): Times {
  const now: Times = Object.assign({}, ...shards)
  return Object.fromEntries(Object.keys(now).sort().map(f =>
    [f, Math.round(before[f] === undefined ? now[f] : before[f] + NEW_WEIGHT * (now[f] - before[f]))]))
}

/** Did all of them run on the image `here` is? An image nobody named is not known to be the same one. */
export const oneImage = (shards: string[], here: string) =>
  shards.length > 0 && !here.includes('unknown') && shards.every(image => image === here)

if (import.meta.main) {
  const [dir, timesFile] = process.argv.slice(2)
  if (!dir || !timesFile) {
    console.error('usage: bun scripts/ci-test-shards.ts <folder of the shards\' timings> <times file>')
    process.exit(2)
  }
  const read = (path: string): Times => JSON.parse(readFileSync(path, 'utf8')).files
  const names = readdirSync(dir).filter(n => existsSync(join(dir, n, 'shard.json'))).sort()
  const shards = names.map(n => read(join(dir, n, 'shard.json')))
  const listed = Bun.spawnSync(['git', 'ls-files', '-z', 'packages/tests'])
  if (listed.exitCode !== 0) throw new Error(`git ls-files: ${listed.stderr}`)
  const tree = listed.stdout.toString().split('\0').filter(isTestFile)

  names.forEach((n, i) => {
    const ms = Object.values(shards[i]).reduce((a, b) => a + b, 0)
    console.log(`${n}: ${Object.keys(shards[i]).length} files, ${(ms / 60_000).toFixed(1)} min of tests`)
  })
  const wrong = misplaced(tree, shards)
  const says = { inNoShard: 'in no shard', inSeveral: 'in more than one shard', unknown: 'not in the checkout' }
  let bad = false
  for (const [kind, files] of Object.entries(wrong) as [keyof typeof wrong, string[]][]) {
    if (!files.length) continue
    bad = true
    console.log(`::error title=Test files ${says[kind]}::${files.length} of ${tree.length} test files are ${says[kind]} (${names.length} shards' lists arrived), the first: ${files.slice(0, 5).join(' ')}`)
  }
  if (bad) {
    console.log('Run all the jobs again: a shard whose list did not arrive, or that was split by other times, is in none of these.')
    process.exit(1)
  }
  console.log(`${tree.length} test files, each in exactly one of ${names.length} shards`)

  const imageOf = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim() : 'unknown'
  const images = names.map(n => imageOf(join(dir, n, 'image.txt')))
  const here = `${process.env.ImageOS || 'unknown'}-${process.env.ImageVersion || 'unknown'}`
  const one = oneImage(images, here)
  console.log(one ? `all on the runner image ${here}` : `not on one known image, so no later run may stand on this one: ${[...new Set([...images, here])].join(' ')}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `one-image=${one}\n`)

  const before = existsSync(timesFile) ? read(timesFile) : {}
  writeFileSync(timesFile, JSON.stringify({ version: 1, files: nextTimes(before, shards) }, null, 2))
}
