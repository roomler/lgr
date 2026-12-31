/**
 * How long a route whose own work may outrun Elysia's limit lets its request run: 255 s, the most Bun takes. ⚠ It keeps
 * the number in one byte: asked for 300, Bun 1.4.4 cut the request at 255 (measured, 2026-12-28, #1729). The front nginx
 * of lgrai.app waits 300 (`proxy_read_timeout 300`), so the server is the one that ends it.
 */
export const LONG_REQUEST_SECONDS = 255

const org = '^/api/org/[^/]+'
/** The routes that call {@link allowLongRequest}. lgrai.app's tunnel knows them by their path alone (`tunnel/streams.ts`). */
const LONG_ROUTES = [
  `${org}/warehouse/product/import$`,
  `${org}/warehouse/bulk-pricing/update$`,
  `${org}/backup/(upload|restore/(inspect|apply))$`,
  `${org}/numbering/last-numbers$`,
].map(p => new RegExp(p))

/** Whether the route at this path is allowed to work for longer than 30 s. */
export const mayBeLong = (path: string): boolean => LONG_ROUTES.some(r => r.test(path.replace(/\/+$/, '')))

/** What this needs of Bun's server: Elysia's context hands it as `server`, null when a test calls `app.handle`. */
interface PerRequestTimeout {
  timeout(request: Request, seconds: number): void
}

/**
 * Lets this request's handler answer after 30 s. Elysia starts `Bun.serve` with `idleTimeout: 30`, and Bun closes a
 * connection whose handler has not answered by then, the handler still running: the person sees a failure for work
 * the server goes on to finish. Measured in production's scripts pod (Bun 1.4.4, Elysia's own default, 2026-12-14,
 * #1225): a handler answering after 40 s was cut at 32 s, one after 25 s answered, and one that called
 * `server.timeout(request, 120)` first answered after 40 s.
 *
 * Call it first thing in a route that may run long over a large org (the Products import, Update Prices over a whole
 * catalogue), and put its path in {@link LONG_ROUTES}; never as a server-wide setting: the 30 s is what frees the connections of clients that went away.
 */
export function allowLongRequest(server: PerRequestTimeout | null | undefined, request: Request, seconds = LONG_REQUEST_SECONDS): void {
  server?.timeout(request, seconds)
}
