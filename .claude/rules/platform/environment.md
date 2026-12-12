---
paths:
  - ".bun-version"
  - "package.json"
  - "bun.lock"
  - "Dockerfile*"
  - "docker-compose.yml"
  - ".env.example"
  - ".env.test"
  - ".github/workflows/**"
  - "packages/api/package.json"
  - "packages/tests/src/setup.ts"
  - "packages/tests/src/unit/bun-pin*"
---

# Rules and traps: Platform: Environment

Part of [`platform.md`](../platform.md), the rule of its area: the pinned Bun, the env files, MongoDB as a single-node replica set, SUPTO variables
Every section stands here as it stood in `CLAUDE.md` until #1197, which keeps one line of each rule there and points here.

## Environment

- **Bun is pinned: `.bun-version` (1.4.4).** Every workflow's setup-bun reads it, the Dockerfile's
  base image is that tag pinned by digest, `package.json#packageManager` names it, and `bun.lock` is
  committed and installed `--frozen-lockfile`. `unit/bun-pin.test.ts` fails on any drift. To bump:
  change all four together, regenerate `bun.lock` with the new Bun, run the full suite. ⚠ Until
  2026-10-23 production and CI ran 1.3.10 and dev machines 1.4.x, and three bugs lived only in
  the runtime nobody ran locally.
- `.env` — development (MongoDB at `localhost:27018/lgr`, no auth)
- `.env.test` — testing (overridden by mongodb-memory-server)
- API `packages/api/package.json` scripts use `--env-file=../../.env` to load root env
- Docker: `docker-compose.yml` runs MongoDB 7 as a **single-node replica set `rs0`** without auth. The healthcheck idempotently runs `rs.initiate()` on first startup. App connects via `mongodb://mongo:27017/lgr?replicaSet=rs0&directConnection=true`. The replica set is required for **multi-document transactions** (used by the goods-receipt-with-product-update flow).
- For local dev (outside Docker), either run the Docker mongo or add `?replicaSet=rs0` to your local URI if your local server is configured accordingly. `mongodb-memory-server` in tests supports replica-set mode — see `setupTestDB()` for the flag.
- `SUPTO_MODE` — `production` (enforces fiscal receipts, immutability) or `development` (default)
- `SUPTO_TIME_SYNC_INTERVAL_MS` — NTP/fiscal device sync interval (default: 6h)
