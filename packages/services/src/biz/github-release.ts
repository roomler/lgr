import { fetchWithTimeout } from './outbound-fetch.js'

/**
 * A published GitHub release, read the way LGR serves its own: the desktop installers
 * (`desktop/release-download.ts`) and the server's update bundles (`node/server-release.service.ts`).
 *
 * - **No token is needed** for a public repository: the release is looked up anonymously, and a
 *   file streams from its public download address, which this module builds from the repository,
 *   the tag and the asset's name, never from an address in the API's answer. A token, when set, is
 *   used for GitHub's higher API limit, and is what a private repository needs: its files then come
 *   through the API's asset endpoint.
 * - ⚠ Either way GitHub answers a file with a REDIRECT to a short-lived signed storage URL, and a
 *   token must not follow it there: the redirect is taken by hand, and the request to storage
 *   carries no Authorization header at all (storage rejects one it did not sign, and it is not ours
 *   to send).
 */

export interface GithubSource {
  fetch: typeof fetch
  repo: string
  token: string
}

/** A file of a release, as the GitHub API reports it. */
export interface ReleaseAsset {
  id: number
  name: string
  size: number
}

export class GithubReleaseError extends Error {
  constructor(readonly statusCode: 502, readonly code: 'upstream', message: string) {
    super(message)
  }
}

/** GitHub API headers; anonymous (no Authorization) when there is no token. */
export function githubHeaders(token: string, accept: string, agent: string): Record<string, string> {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    Accept: accept,
    'User-Agent': agent,
    'X-GitHub-Api-Version': '2022-11-28',
  }
}

/**
 * The release under `tag`, or null when there is none. The tags endpoint never returns a draft (a
 * draft has no tag). A GitHub error other than 404 throws, so a caller never caches an outage as
 * "no such release".
 */
export async function releaseByTag(src: GithubSource, tag: string, agent: string): Promise<{ prerelease: boolean; assets: ReleaseAsset[] } | null> {
  const res = await src.fetch(`https://api.github.com/repos/${src.repo}/releases/tags/${encodeURIComponent(tag)}`, {
    headers: githubHeaders(src.token, 'application/vnd.github+json', agent),
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 404) return null
  if (!res.ok) throw new GithubReleaseError(502, 'upstream', `GitHub answered ${res.status} for the release lookup.`)
  const rel: any = await res.json()
  if (rel?.draft) return null
  const assets = (Array.isArray(rel?.assets) ? rel.assets : [])
    .map((a: any) => ({ id: Number(a.id), name: String(a.name || ''), size: Number(a.size) || 0 }))
    .filter((a: ReleaseAsset) => Number.isFinite(a.id) && a.name)
  return { prerelease: !!rel?.prerelease, assets }
}

/**
 * The tags of the repository's releases that are published (a draft is left out: it has no tag a release is fetched
 * by), newest first as GitHub lists them, at most `pages` pages of 100. A GitHub error throws, as `releaseByTag`'s.
 */
export async function publishedReleaseTags(src: GithubSource, agent: string, pages = 3): Promise<Array<{ tag: string; prerelease: boolean }>> {
  const tags: Array<{ tag: string; prerelease: boolean }> = []
  for (let page = 1; page <= pages; page++) {
    const res = await src.fetch(`https://api.github.com/repos/${src.repo}/releases?per_page=100&page=${page}`, {
      headers: githubHeaders(src.token, 'application/vnd.github+json', agent),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new GithubReleaseError(502, 'upstream', `GitHub answered ${res.status} for the list of releases.`)
    const list: any = await res.json()
    if (!Array.isArray(list)) throw new GithubReleaseError(502, 'upstream', 'GitHub answered the list of releases with something else.')
    for (const r of list) {
      if (!r?.draft && typeof r?.tag_name === 'string') tags.push({ tag: r.tag_name, prerelease: !!r.prerelease })
    }
    if (list.length < 100) break
  }
  return tags
}

/**
 * One file of the release under `tag`, as a streaming Response. The caller has already checked the
 * file is one it may serve, and one of THAT release's assets.
 *
 * `until` (#1471, mend 1): what the deadline of the storage hop bounds. `headers` (the default) for a file streamed on to
 * a client, `body` for a small file the caller reads whole (a `.sig`): a storage host that sends the head and then stalls
 * holds the read past it otherwise.
 */
export async function openReleaseAsset(src: GithubSource, tag: string, asset: ReleaseAsset, agent: string, { until = 'headers', timeoutMs = 15_000 }: { until?: 'headers' | 'body'; timeoutMs?: number } = {}): Promise<Response> {
  let url = `https://api.github.com/repos/${src.repo}/releases/assets/${asset.id}`
  const askApi = (at: string) => src.fetch(at, {
    headers: githubHeaders(src.token, 'application/octet-stream', agent),
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  })
  let first = src.token
    ? await askApi(url)
    : await src.fetch(`https://github.com/${src.repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`, {
      headers: { 'User-Agent': agent },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  // ⚠ A repository that was transferred or renamed answers its old API path with a redirect to
  // `api.github.com/repositories/<id>/…`. That is the same request at its new address, not the file.
  // Taken as the storage hop below, it is asked without the octet-stream Accept, GitHub answers the
  // asset's JSON description with a 200, and that would be streamed out as the installer (or as a
  // master's update bundle). So it is asked again, the same way and by hand. Only a redirect that
  // LEAVES the API is the storage hop. GitHub sends one such move; more is refused, not followed.
  if (src.token) {
    for (let moves = 0, next = movedOnApi(first, url); next; next = movedOnApi(first, url)) {
      if (++moves > 2) throw new GithubReleaseError(502, 'upstream', 'GitHub moved the file\'s address more than twice.')
      url = next
      first = await askApi(url)
    }
  }
  let res = first
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.get('location')
    if (!location) throw new GithubReleaseError(502, 'upstream', 'GitHub redirected without a location.')
    // FR-20.53: the redirect target streams the file on to the client, so only the wait for its
    // response is bounded — a slow but healthy download is never cut off. A small file read whole asks `body`.
    res = await fetchWithTimeout(location, { headers: { 'User-Agent': agent } }, { timeoutMs, until, fetchImpl: src.fetch })
  }
  if (!res.ok) throw new GithubReleaseError(502, 'upstream', `The file could not be fetched (${res.status}).`)
  return res
}

/** Where a redirect from GitHub's API points, when it stays on the API (a moved repository); else null. */
function movedOnApi(res: Response, from: string): string | null {
  if (res.status < 300 || res.status >= 400) return null
  const location = res.headers.get('location')
  if (!location) return null
  let to: URL
  try {
    to = new URL(location, from)
  } catch {
    return null
  }
  return to.protocol === 'https:' && to.host === 'api.github.com' ? to.toString() : null
}
