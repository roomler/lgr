---
paths:
  - "packages/tests/**"
  - "packages/e2e/**"
---

# Rules and traps: Platform: Tests

Part of [`platform.md`](../platform.md), the rule of its area: integration test setup, clearCollections, E2E setup and the numbered E2E gotchas, which command checks which change
Every section stands here as it stood in `CLAUDE.md` until #1197, which keeps one line of each rule there and points here.

## Test Setup

**Integration tests** (`packages/tests/`):
- `mongodb-memory-server` for isolated DB per test run
- `setupTestDB()` / `teardownTestDB()` / `clearCollections()` helpers
- A test calls a business service directly, or a route in process with `.handle(…)`
- ⚠ `clearCollections()` empties only the collections a document may have entered since the last clear,
  as `tests/src/written-collections.ts` records them from the driver (#1018). Hand a child process the
  database only through `testDbUri()`: what the child writes passes no record, and `testDbUri()` makes
  every later clear of the file empty everything.
- ⚠ A document's "today" is the org's day (`orgToday`, Sofia by default), never `new Date().toISOString().slice(0, 10)`,
  the UTC date: from 22:00 to 24:00 UTC they differ, and a test comparing them fails every run then (#1442). In a
  `tillWorld` it is `receipt-world.ts#TODAY()`, and a stored date is compared with it through `dayOf` (#1899). A UTC date
  a test only SENDS is fine (the day before, in Sofia). The same for a yearly series: its year is the document's date's
  in the org's zone, never `new Date().getFullYear()` (`helpers/factories.ts#orgYearNow`, `orgTodayNow`, `orgDayAfter`;
  `createTestOrg`'s org is in Berlin, an org made without a zone in Sofia), and a document dated `'2026-…'` numbers in
  2026 in any year. Run files at another moment with the preload
  `src/clock-at.ts`: `TZ=UTC LGR_TEST_CLOCK_AT=23:30 bun run test --preload ./packages/tests/src/clock-at.ts <files>`,
  and the same at `12:00`: what fails only at 23:30 is a date (its header says what it cannot move).
- ⚠ A model a test compiles for itself (a probe) leaves Mongoose's registry in its teardown (`mongoose.deleteModel`):
  a later file of the same process reads every registered model (#1443). The generation of what replicates reads only
  what `db/models` exports (`declaredModels`).
- ⚠ A JSON text holds times, and a time holds short figures: `/8\.75/` matches `…:58.752Z` (#1787). Look for
  `/(?<!\d\d:\d\d:|\d)8\.75/`; a lookbehind of `:` alone also hides `"price":8.75`. What a spy writes in the middle of
  the code under test is awaited before the spied call answers: only begun, it races the code's next read.

**E2E tests** (`packages/e2e/`):
- Playwright against `http://localhost:4001`
- Auto-starts API via `webServer` config
- For Vuetify v-select: use `getByRole('combobox', { name: /label/i })` not `getByLabel()` (clearable icon causes strict mode violations)

⚠ **E2E gotchas** (numbered: specs cite them as "E2E gotcha N"; the story is in `docs/history/files.md`, Document Import):
1. Playwright spawns its workers with `process.execPath`. Under `bunx` on a machine with no **Node** on PATH, every
   worker dies with `code=143` before the browser launches. Install Node, or run E2E on CI.
2. A **spec** file cannot `import type` from `@playwright/test` (the build fails with an opaque `BuildMessage {}`);
   a **helper** module can. That is why no spec type-imports.
3. **Vuetify `v-switch` has role `checkbox`, not `switch`.** `getByRole('switch')` matches nothing; use `getByLabel(/…/i)`.
4. **Ad-hoc Playwright scripts run under `node`, not `bun`**: `chromium.launch()` under Bun hangs until the 180 s
   launch timeout. The `bunx playwright test` runner is fine.
5. The default `workers: 4` can overwhelm a dev laptop: re-run serially before believing a mass failure.
6. **A v-select is not opened by clicking the combobox you found it with**: the click times out with "intercepts
   pointer events". Use `tests/helpers/vuetify.ts#openSelect` / `chooseOption`, and assert a select's value with
   `toHaveValue`, never `toHaveText` (an `<input>`'s text is always `""`).
7. **`locator.isVisible({ timeout })` does not wait**: use `tests/helpers/vuetify.ts#appears`.
8. **"Passed on its second try" is not "flaky" until it is counted**: a retried test may fail every time on the
   faster runner. The nightly opens an issue naming a retried or failed test.
9. **A server you started for E2E keeps the `index.html` it read when it started**: after `bun run build` it names
   chunks that are gone, and every page shows "LGR could not start" (`web/index.html`). Restart it after each build.
10. **Chromium does not hand a spec the body of a multipart request that carries a file**: `postData()` and
    `postDataBuffer()` come back empty. Prove what such a request asked by what the server did (`products-import.spec.ts`).
11. **On a list that puts its drafts first (#1296) a draft's number holds an issued one's**: `DRF-ORDI-2026-00003`
    contains `ORDI-2026-00003`, and the draft stands first. Find a document on a list by its whole number
    (`getByRole('link', { name, exact: true })`, `tests/helpers/row-actions.ts#rowOf`), never `hasText`. What a spec
    issued stands after every draft the night left, past a page of them off page one: open the list with
    `?q=<number>`, or, in a walk, keep a few drafts (`tests/helpers/ux-budget.ts#fewDraftsAhead`).
12. **Another person in one browser gets a page of their own**: close the first page, clear the cookies, open a new one,
    then `loginForApp`. A page whose session is cleared under it is refused, marks its tab signed out
    (`lgr_signed_out`), and that tab never takes the session `loginForApp` leaves in localStorage (#1723).
13. **A field that opens with `autofocus` takes the focus a moment after it is drawn**: wait for it (`toBeFocused`)
    before filling a field beside it, or what is typed lands in the first (`product-suppliers-recorded.spec.ts`, #1723).

## Post-Implementation Testing

After every feature or fix, verify your changes:

| Change type | Command | What it checks |
|-------------|---------|----------------|
| Backend (models, services, controllers) | `bun run test` | Integration tests (mongodb-memory-server) |
| Frontend (views, stores, composables) | `bun run build` | TypeScript + Vite build (the web app + desktop-ui) |
| Full-flow (auth, routes, UI+API) | `bun run test:e2e` | Playwright E2E tests |

Run the **most specific** command first. If a backend change also affects the frontend, run both.
