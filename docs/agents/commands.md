# Commands

Moved whole from `CLAUDE.md` (#1197), which keeps the daily few. `package.json` lists every script.

## Commands

```bash
# Development
bun run dev                  # Unified API (4001) + the web app's Vite server (4200, proxies /api and /ws); `bun run dev -- api` = API only
bun run start                # Production: unified API (4001) serving the built web app
bun run build                # Build the web app (packages/web: the portal + every module) and desktop-ui
bun run check:web            # The web app's bundle budget (FR-24.15)
bun run typecheck            # tsc + vue-tsc against scripts/typecheck/*.baseline.json (FR-32.2); CI's `typecheck` job.
                             # A new error fails; so does a fixed one until `bun run typecheck --update` shrinks the baseline
bun run lint                 # oxlint, 4 rules (.oxlintrc.json), against scripts/lint/baseline.json the same way (FR-32.5)
bun run seed                 # Seed database (Acme Corp + Beta Inc)
bun run migrate              # Apply pending versioned migrations (--status lists them; FR-20.19)

# Desktop (a server-mode client - it opens the cloud app; no local mode, no local data)
bun run dev:desktop-ui       # The shell's own pages (4081)
bun run tauri:dev            # Tauri desktop shell
bun run tauri:build          # Build Tauri app

# Testing
bun run test                 # All integration tests (mongodb-memory-server)
bun test packages/tests/src/integration/auth.flow.test.ts  # Single test file
bun run test:e2e             # Playwright E2E tests
bun packages/tests/src/with-test-mongo.ts bun packages/e2e/scripts/nightly.ts --grep @smoke --retries=0
                             # The PR smoke (FR-32.6, e2e-smoke.yml): the five `@smoke` tests, on a pull request touching the UI
cd packages/e2e && bunx playwright test tests/warehouse.spec.ts  # Single E2E file

# Infrastructure
docker compose up -d         # Start MongoDB (no auth, port 27018)
```
