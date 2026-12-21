/**
 * #1474: a request whose address names a value that was never there is not sent. A link or a call built as
 * `` `/invoicing/invoices/${row.id}/edit` `` from a row without that field reads `/invoices/undefined/edit`; the form
 * on that address took `undefined` as its id and asked `GET /invoices/undefined`, which the server answered with a
 * cast error (now a 404). The web's HTTP client refuses such an address itself (`useHttpClient`'s request
 * interceptor): the refusal is a 404 of its own (`record_id_missing`), so a form says "not found" with Back, as it
 * does for an id the server does not know, and nothing reaches the server.
 */

/** The code of that refusal. The shell says it in the reader's language (`ui-shell/HomeBanner.vue`). */
export const RECORD_ID_MISSING = 'record_id_missing'

/** What a missing value reads as once written into a string. */
const WRITTEN_OUT = new Set(['undefined', 'null', 'NaN', '[object Object]'])

/** The segment of `url`'s path that is a missing value written out, or null when there is none. The query is not read. */
export function missingPathValue(url: unknown): string | null {
  const path = String(url ?? '').split(/[?#]/)[0]
  for (const raw of path.split('/')) {
    let segment = raw
    try {
      segment = decodeURIComponent(raw)
    } catch {
      // Not an escape sequence: the segment as written.
    }
    if (WRITTEN_OUT.has(segment)) return segment
  }
  return null
}

/** The refusal a request to such an address is answered with, before it is sent: shaped as the server's 404. */
export function missingIdRefusal(config: unknown, segment: string): Error & { config: unknown; response: { status: 404; data: { code: string; message: string }; headers: Record<string, string>; config: unknown } } {
  return Object.assign(new Error(`Not sent: the address names no record ("${segment}")`), {
    config,
    response: {
      status: 404 as const,
      data: { code: RECORD_ID_MISSING, message: 'Not found: this address names no record.' },
      headers: {},
      config,
    },
  })
}
