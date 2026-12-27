import { OLDEST_SUPPORTED_SERVER } from '../packages/config/src/supported-versions'

/**
 * FR-20.129 (#1293): a server release is not built while `OLDEST_SUPPORTED_SERVER` names another version than the newest server
 * published before it. `server-release.yml` runs this on every signed build, so the rehearsal stops, before any lane has run.
 *
 *   gh api "repos/$GITHUB_REPOSITORY/releases" --paginate --jq '.[] | select(.draft | not) | .tag_name' \
 *     | bun scripts/check-supported-server.ts <version>
 *
 * With no release read it refuses: an answer that failed must not read as "nothing to compare with".
 */
type Version = [number, number, number]
const versionOf = (s: string): Version | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(s)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
const order = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** The newest published server older than `version`, of the tags of every release (`desktop-v…` and others among them). */
export function serverBefore(version: string, tags: string[]): string | null {
  const mine = versionOf(version)
  if (!mine) throw new Error(`'${version}' is not N.N.N`)
  const older = tags
    .map(t => /^server-v(.+)$/.exec(t.trim())?.[1] ?? '')
    .map(versionOf)
    .filter((v): v is Version => !!v && order(v, mine) < 0)
    .sort(order)
  return older.at(-1)?.join('.') ?? null
}

/** What stands in the way of releasing `version`, or null. */
export function refusal(version: string, tags: string[], oldest: string = OLDEST_SUPPORTED_SERVER): string | null {
  const before = serverBefore(version, tags)
  if (!before) return `no published server release older than ${version} was read, so the oldest supported server cannot be checked`
  if (before === oldest) return null
  return `packages/config/src/supported-versions.ts says the oldest supported server is ${oldest}, and the release before ${version} is ${before}. `
    + `Set OLDEST_SUPPORTED_SERVER to ${before}, and run the lanes its comment names with ${before} and ${version}.`
}

if (import.meta.main) {
  const why = refusal(process.argv[2] ?? '', (await Bun.stdin.text()).split('\n'))
  if (why) {
    console.error(`::error title=The oldest supported server::${why}`)
    process.exit(1)
  }
  console.log(`The oldest supported server is ${OLDEST_SUPPORTED_SERVER}, the release before ${process.argv[2]}. Before ${process.argv[2]} is promoted, run the lanes that packages/config/src/supported-versions.ts names with both.`)
}
