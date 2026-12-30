---
paths:
  - "packages/api/src/**"
  - "packages/services/src/**"
  - "packages/config/src/**"
  - "packages/fiscal/src/**"
  - "packages/reporting/src/**"
  - "packages/migrations/src/**"
  - ".env.example"
  - "docker-compose.yml"
  - "deploy/ocr/**"
  - "packages/tests/src/unit/{published-secrets,outbound-timeouts}*"
---

# Rules and traps: Platform: Secrets, auth, outbound calls, startup and events

Part of [`platform.md`](../platform.md), the rule of its area: secrets and node role, outbound deadlines, the auth plugins and the session cookie, startup, schedulers, background task owners, shutdown, the event bus
Every section stands here as it stood in `CLAUDE.md` until #1197, which keeps one line of each rule there and points here.

## Secrets and node role (S-02, #157, FR-20.1/FR-20.17)

- `config.requiredSecret` refuses in production: an empty value, the dev fallback, anything under 32
  characters, and **every secret value published in `.env.example`, `docker-compose.yml` and
  `deploy/ocr/ocr-secret.example.yaml`** (`PUBLISHED_EXAMPLE_SECRETS`, SHA-256 only, never the values).
  ⚠ Adding an example secret to any of those files fails `unit/published-secrets.test.ts` until its
  hash is added to the list.
- `LGR_NODE_ROLE` = `global` (default) or `master`; anything else refuses to start. Feature code asks
  `nodeRole()` from `config`, never a host name or another variable.

## Outbound calls have deadlines (FR-20.53)

`fetch` has none: a host that accepts and never answers holds the request forever. Every call to
another server goes through **`services/biz/outbound-fetch.ts#fetchWithTimeout`** (or passes its own
`signal`): `until: 'body'` (default) bounds the whole exchange, `until: 'headers'` only the wait for the
response, for a body streamed on to a client (the installer download). ⚠ `unit/outbound-timeouts.test.ts`
scans server code and fails on any `fetch(` call without one.

## A request answers within 30 s, unless its route says otherwise (#1225)

Elysia starts `Bun.serve` with `idleTimeout: 30`, and Bun closes a connection whose handler has not answered by
then, the handler still running: the person sees a failure (a 502 behind nginx) for work the server goes on to
finish. Measured in production's scripts pod on 2026-12-14 (Bun 1.4.4): a handler answering after 40 s was cut at
32 s. A request to an org's address is given 255 s at lgrai.app (`tunnel/router.ts`), and the tunnel ends one that moves
nothing for 150 s: longer than a request waits its turn on the org's server. ⚠ A route whose own work may pass Bun's 30 s over a large org calls **`lib/long-request.ts#allowLongRequest(server,
request)`** first thing, which gives that request 255 s, the most Bun takes (more is cut there all the
same; the front nginx of lgrai.app waits 300: `proxy_read_timeout 300`, `client_max_body_size 50m`): the Products import, Update Prices and the backup's upload,
inspection and restore do. ⚠ Its path goes into `LONG_ROUTES` beside it: by that alone the tunnel gives it 250 s of
silence (#1765; `unit/long-routes.test.ts`). Never raise
`idleTimeout` for the whole server: it is what frees the connections of clients that went away. In a test that
calls `app.handle`, `server` is null and the call does nothing.

## A request's body is bounded before it is read (FR-29.37)

Elysia parses a body, and a socket's message, BEFORE any guard asks who sent it. So `unified.ts` has
**`lib/request-bodies.ts`** around everything: `boundBodies` (outermost) and `boundedSockets` (`listen`'s
`websocket`). Without a signed token a body may be 256 KB, with one 8 MB, a file or a form 128 MB; and what it takes in
memory once parsed is counted over its bytes first (`services/http/json-weight.ts`), because its size does not say it, and so are its
objects: a route makes a row of each, 8 to 9 KB.
- ⚠ **A route that takes a whole list or a file's rows as JSON goes into `LIST_ROUTES` or `IMPORT_ROUTES`** (50 MB, what lgrai.app's front
  takes), or a large org is refused with 413 where a small one is not. Prefer a request in parts.
- ⚠ **A route that takes a large file writes it onto the disk as it comes** (#1729, the backup's upload): `parse: 'none'`, its own
  check of who asks, then `lib/form-file.ts#receiveFormFile`; never `formData()` or `arrayBuffer()`, which hold it whole.
- ⚠ **An answer in the middle of an upload may not arrive**: the bytes still coming reset the connection. A page checks a
  file's size before it sends it.
- ⚠ Never parse foreign text that did not pass there without `weighJson` first: a text inside a text, a file's own JSON, a
  header's (a token has `TOKEN_MAX`), a BSON document (`bsonKeysTooHeavy`).
- ⚠ The gate stands only on the listening server: a test that builds its own app from `createApiApp` does not have it.
- The costs are the engine's: **measure them again when Bun is raised** (the rows are in `unit/json-weight.test.ts`).
- ⚠ **A request that says no length is no exception, it is every request through an org's address** (the tunnel drops the
  length), and a print between the two pods. It takes its place as it comes (`Share#asItComes`), never the largest there
  may be: that made one small upload hold up every save of the shop (#1758). ⚠ Places that grow can wait for one another
  for ever: one at a time may pass the end.
- A route that writes its file to the disk as it comes goes into `TO_DISK` with its own limit, and takes one small place. ⚠ Only
  one that never holds the file: there `formData()` and the like throw.
- A request that waits is given more than Bun's 30 s, and 30 again when it goes on. ⚠ Elysia calls what stands around it
  with the request alone: the server is asked of the app (`app.server`). A route that reads its own form and works long
  calls `allowLongRequest` after it has read it.
- Large bodies wait for their turn (`Share`), documents, files and strangers each in a line of their own, counted for each
  caller: an account, a till, a shop's server, never the organisation. A 503 `server_busy` was never run. ⚠ What holds a
  body past its answer (a timer, a promise, a listener) is a leak that no single request shows: send many in a row. And
  never `Bun.gc(true)` in a request: it stops everybody. Whoever holds a place among the parsed never waits for one among the bodies.

## Auth Pattern

`AuthService` is an Elysia plugin (`packages/api/src/auth/auth.service.ts`) that:
- Derives `user` from the `Authorization: Bearer` header, or from the session cookie only when no
  header is sent (S-22: a non-empty Bearer is used exclusively, and an invalid one is never rescued
  by the cookie). Rules in `services/biz/session-token.ts`, shared by both auth plugins.
- ⚠ **The session cookie is `__Host-auth`** (FR-20.72, P0a-8), and so are the OAuth flow cookies
  (`__Host-oauth_state` / `_handoff` / `_pending`, `api/src/auth/oauth-cookies.ts`): an
  org's address `<slug>.lgrai.app` is a sibling subdomain, and the prefix is what stops it planting
  them. Always `Secure` + `Path=/`, and cleared with explicit attributes, **never `remove()`**
  (it sends no Path/Secure, so the browser ignores it). **A same-site request never authenticates
  by cookie** (`isSameSiteRequest`: `Sec-Fetch-Site: same-site`, or, from a browser that sends
  none, an `Origin` that is another origin of `OAUTH_FRONTEND_URL`'s site); `oauth_state` is
  exempt (the callback is same-site against a localhost fake provider). ⚠ **The plain names
  (`auth`, `oauth_*`) are neither written nor read** since release N+1 (2026-10-24): a subdomain
  CAN plant a plain cookie for lgrai.app, so never add a fallback to them.
- `api/src/isolation-headers.ts` puts `Cross-Origin-Resource-Policy: same-origin` and
  `Origin-Agent-Cluster: ?1` on every response. ⚠ Elysia's `onRequest` takes a handler ONLY: an
  options object passed first (`{ as: 'global' }`) is registered AS the hook and every request
  throws. Request hooks are always global.
- Provides `{ isSignIn: true }` macro for route protection
- JWT payload: `{ id, email, username, firstName, lastName, orgId, operatorCode?, rid?, rv?, iid?, tv?, amr? }`. ⚠ FR-27 P3-5:
  no `role`, `permissions` or `areas`: what a person may do is their role, read live on every request (`grantOf`, `can`),
  and the SPA gets it from the sign-in answer and `/auth/me` (`access`). Never add a reader of the token's legacy claims.
- Single JWT issued by Portal, validated by all controllers in the same process

Every controller of a domain (`packages/api/src/<domain>/controllers/`) uses `AppAuthService` instead
(`packages/services/src/http/app-auth.service.ts`): the same chain (`session-auth.ts`), which verifies a
token and issues none, and admits no identity-only token. The portal's own controllers
(`packages/api/src/controllers/`) use `AuthService`.

A person and their memberships (multi-org sign-in), each browser tab keeping its own org (⚠ never read
`lgr_token` / `lgr_org` yourself), OAuth and FR-27's roles: [`.claude/rules/access.md`](../access.md).

## Whether the database is there (#1628)

- ⚠ **Mongoose's `readyState` goes by the wall clock; ours does not.** It calls a connection down 20 s after the last
  heartbeat by `Date.now()`, so a clock set forward read as an outage. `db/connection.ts` keeps that stamp on the steady
  clock. A Mongoose upgrade that renames `_lastHeartbeatAt` undoes it: `clock-forward.flow.test.ts` fails then.
- ⚠ A test that moves `performance.now` past 20 s moves that silence too: `helpers/database-heard.ts`.

## Startup & Shutdown

- **Startup**: NTP time verification, schedule periodic time sync. No reset of fiscal device statuses at boot
  (FR-24.46): with two pods it marked offline the devices the sibling held. The `fiscal-presence` scheduler
  marks offline only what no live presence row holds
- ⚠ **A timer that begins work by itself goes through `scheduler/registry.ts#beginByItself`**, or it begins in a
  handover's pause (`POST /drain`), or after the stop.
- ⚠ **A scheduled job that writes down for good that a call failed asks `scheduler/run-signal.ts#callCut` first**, or
  runs that part with `neverCut`: the pause ends a run's network calls, and that says nothing of the other server. It asks
  again after a body read whose error it swallows: a 200 cut in its body reads as an empty answer.
- **Schedulers start independently** (FR-20.23): `unified.ts` hands them to
  `services/scheduler/registry.ts#startSchedulers`, each in its own `try`, each tick caught, each with a
  health record (`schedulerHealth()`). ⚠ They used to share one `try { } catch { }`, so a failed NTP check
  at boot silently left backup, digest and retention unstarted. A new scheduler goes in that list.
- **Background tasks have an owner** (`services/background/task-owner.ts`): `{process, pod, heartbeatAt}`,
  refreshed every 30 s by the process running them. Any process fails open tasks whose owner went
  quiet for 2 minutes (or, for tasks recorded before owners, started over an hour ago) — never every
  `processing` task at boot, which would fail the tasks of the pods still running.
- **Work begun with `void` after a request answered must not reject**: nothing catches it, and an unhandled rejection ends the
  whole API process (Bun exits 1). `updateProgress` and `failJob` never do; an end that could not be written is kept and
  written with a later heartbeat (`writeOwedEnds`), or an org with a job `processing` could not move (#1852).
- **Shutdown**: SIGTERM/SIGINT → disconnect all fiscal devices via `disconnectAll()`

## Cross-Module Event Bus (implemented)

In-process typed event bus at `packages/services/src/events/event-bus.ts`. Handlers registered at startup in `unified.ts` via `registerEventHandlers()`.

**Active event flows** (the actual `DomainEvent` union): `invoice.posted` → Accounting `JournalEntry`; `payment.recorded` → payment `JournalEntry`; `stock.movement.confirmed` → valuation `JournalEntry`; `pos.session.closed` → batch dispatch + `JournalEntry`.

**Planned event flows (not yet implemented):** `sales.order.confirmed` / `purchase.order.confirmed` / `approval.*` / `production.completed`. Order↔reservation sync is deliberately NOT event-driven — it's direct `syncOrderForInvoice` calls from the invoice controller.
