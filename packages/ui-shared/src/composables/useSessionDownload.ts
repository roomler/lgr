import { httpClient } from './useHttpClient'
import { decodeBlobError, filenameFromDisposition, triggerBlobDownload } from './useInvoicingExport'

/** The filename a `Content-Disposition` header names: read here too, where every other download takes it from. */
export { filenameFromDisposition }

/**
 * Download a file as THIS tab's session (multi-org sign-in, Phase 3).
 *
 * ⚠ Never a plain link to the API. An `<a href="/api/…">` carries only the session cookie, and the
 * cookie names the org this browser entered LAST, in any tab. With each tab in its own org, a
 * download link in one tab would arrive as another tab's org and be refused (403, the tenant
 * guard), or worse, be answered for the wrong org on a route that takes no org in its path. This
 * fetches with the tab's own bearer token and saves the response under the server's filename.
 *
 * `path` is relative to the API base, like every `httpClient` call (`/org/:orgId/…`).
 */
export async function downloadAsSession(path: string, fallbackName = 'download'): Promise<void> {
  try {
    const res = await httpClient.get(path, { responseType: 'blob' })
    triggerBlobDownload(res.data, filenameFromDisposition(res.headers['content-disposition']) || fallbackName)
  } catch (e) {
    await decodeBlobError(e)
  }
}

/**
 * The same, for a route that takes what to render as a JSON body (the Products export: a filter, the columns and their
 * headings). A failure is thrown with its JSON body decoded (`decodeBlobError`), so the caller reads `code` and `message`.
 */
export async function postDownloadAsSession(path: string, body: unknown, fallbackName = 'download'): Promise<void> {
  try {
    const res = await httpClient.post(path, body, { responseType: 'blob' })
    triggerBlobDownload(res.data, filenameFromDisposition(res.headers['content-disposition']) || fallbackName)
  } catch (e) {
    await decodeBlobError(e)
  }
}
