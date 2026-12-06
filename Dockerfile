# Three images from one build (FR-20 B03). Name the target: `scripts/deploy-prod.sh` always does.
#
#   runtime  what production SERVES: the server package (`dist/lgr-server`, built and checked in the
#            `package` stage below) and the runtime it needs, started as a master starts it. No
#            workspace, no node_modules, no script that is not in the package: the cloud runs the
#            bytes a shop's server runs (scripts/check-image.ts holds the image to that in CI).
#   ops      the WORKSPACE (what every image was until 2026-12), idle by default. Production's
#            scheduled jobs and the one idle pod where a person's or a session's script runs. It
#            never serves: its default command only waits.
#   source   `ops`, started as a server from source. The DEFAULT target (the last stage), for what
#            builds without naming one: the local compose stack and the field lanes' throwaway
#            global. Never pushed as production's image (the deploy script reads `lgr.target`).
#
# The stages are ordered by how often their inputs change, slowest first, so a deploy rebuilds,
# pushes and pulls only what its commit touched:
#
#   base     the pinned Bun image + the OS libraries Chrome needs     the base digest, the list, or the month
#   deps     node_modules + puppeteer's Chrome (1.15 GB)              a dependency in a package.json, or bun.lock
#   web      the built SPA (8 MB)                                     a UI package or `config`
#   pdf      the PDF browser a master prints with (in `runtime`)      puppeteer's version, or its lock
#   builder  `deps` + git, which the package check reads .gitignore with   as `deps`
#   package  the repository, built into the server package and checked     every commit
#   runtime  the package (35 MB), on `base` and `pdf`                 every commit
#   ops      the repository (25 MB), on `deps` and `web`               every commit
#
# ⚠ Until 2026-11 the whole repository was copied BEFORE `bun install`, and the OS libraries were
# installed after it. So every commit, a one-line fix included, re-ran the install (~35 s), the
# apt step (~75–110 s) and the SPA build (~32 s), made 1.5 GB of layers whose content had not
# changed, pushed them (~100 s) and had the node pull them: 2 min of build and 1.8 min of push in
# a 4.9 min deploy on 2026-11-10, and the 176 deploy logs the build host keeps show the same shape
# back to 2026-09-26. `scripts/deploy-prod.sh` prints where a deploy's time went (`DEPLOY_TIMING`),
# and unit/image-layers.test.ts keeps this order.
#
# The cache keys are content, not time: BuildKit hashes what a COPY selects (mode, owner, size and
# bytes; not mtime), so `src` below can be rebuilt on every commit and the stages that copy a part
# of it are still reused when that part did not change.

# ── Base: the runtime's OS ──
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS base
# Puppeteer's Chrome goes where the non-root runtime user can read it. Its default, ~/.cache, is
# /root/.cache here: mode 700, so the app could not start a browser once it stopped being root.
ENV PUPPETEER_CACHE_DIR=/app/.cache/puppeteer

# Puppeteer/Chromium system libs — required by the PDF export (reporting, Puppeteer).
# The bun:slim image omits these, which causes libglib-2.0.so.0 not found.
# ⚠ This layer is reused until the base digest, this list or OS_REFRESH changes. The packages are
# not pinned, so the deploy script passes the month: the first deploy of a month reinstalls them
# (and everything above them, one slow deploy), and every other deploy of that month ships the
# same bytes. Without the argument the layer simply stays as it was first built.
ARG OS_REFRESH=unset
RUN echo "OS packages as of ${OS_REFRESH}" \
  && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates fonts-liberation \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libc6 libcairo2 \
    libcups2 libdbus-1-3 libdrm2 libexpat1 libgbm1 libglib2.0-0 libgtk-3-0 \
    libnspr4 libnss3 libpango-1.0-0 libx11-6 libx11-xcb1 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 wget xdg-utils \
    tini \
  && rm -rf /var/lib/apt/lists/*

# ── The repository, cut into the two parts the cached stages read ──
# This stage runs on every commit and is cheap (a copy, two `cp` and one short script). Nothing
# ships from it.
#   /manifests  every package.json and the lockfile: all `bun install` reads. Each package.json
#               goes in without its `exports` (scripts/install-manifests.ts). The install never
#               opens that key, and a new module is a new line in it: copied whole, such a line
#               made the 1.15 GB `deps` layer again, 15 times in the 24 merges that changed a
#               manifest between 2026-10-28 and 2026-11-11. The image's own package.json files
#               are the repository's, whole: `COPY . /app` in `package` and `ops` puts them back.
#   /ui         what the SPA is built from. The module graph of `packages/web` (its modules are in
#               `packages/web/src/modules` since FR-24.31) is `web`, `config`, `ui-shared` and
#               `ui-shell` (measured 2026-11-10: 665 modules, none anywhere else), and
#               unit/image-layers.test.ts fails when a UI file starts
#               importing from outside them. Such a build would fail here, loudly, never go stale:
#               the other packages exist in the `web` stage as a package.json and nothing else.
#               With them go the root tsconfig files their tsconfig.json extend (FR-32.1): Vite
#               reads them (`useDefineForClassFields`), and a missing base fails the build.
FROM base AS src
COPY . /src
RUN cd /src \
  && mkdir -p /manifests /ui/scripts \
  && cp --parents package.json bun.lock packages/*/package.json /manifests/ \
  && bun scripts/install-manifests.ts /manifests \
  && cp -a --parents packages/web packages/config packages/ui-* /ui/ \
  && cp -a tsconfig.base.json tsconfig.server.json tsconfig.dom.json /ui/ \
  && cp -a scripts/check-web-bundle.ts /ui/scripts/

# ── Dependencies ──
FROM base AS deps
WORKDIR /app
COPY --from=src /manifests/ /app/
RUN bun install --frozen-lockfile

# ── Build the web app (FR-24.21: one SPA; FR-24.15 keeps it within its budget) ──
# ⚠ Reused whole when no UI input changed, and its build id with it (`<meta name="lgr-build">`,
# which the server sends back as `x-lgr-build`): a deploy that changed no UI file tells no open
# tab that there is a new version to load (FR-24.14), because there is none.
FROM deps AS web
COPY --from=src /ui/ /app/
RUN cd /app/packages/web && bun run build && cd /app && bun scripts/check-web-bundle.ts

# ── The PDF browser, as a master carries it (FR-20.25) ──
# `chrome-headless-shell` at the build puppeteer pins, taken from the cache the install above
# filled and placed only once its tree matches packages/server/pdf-browser.lock.json. Keyed on the
# two files it reads, so it is reused until puppeteer or the lock changes.
FROM deps AS pdf
COPY packages/server/pdf-browser.lock.json /app/packages/server/pdf-browser.lock.json
COPY scripts/fetch-pdf-browser.ts /app/scripts/fetch-pdf-browser.ts
RUN bun scripts/fetch-pdf-browser.ts --platform linux --out /pdf --cache "$PUPPETEER_CACHE_DIR"

# ── What the package's build needs and no image ships ──
# git: `check-package.ts` asks it which of the package's paths the repository ignores. Under the
# repository, so it is reused on every commit, and in a stage of its own, so it reaches no image.
FROM deps AS builder
RUN apt-get update && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*

# ── The server package: built from the allow-list, then checked (FR-20.26) ──
# The same two commands CI and a release run. The build context has no .git (.dockerignore), so
# whoever builds says which commit this is: the deploy script and CI pass all three, the last one
# only because they built from a clean checkout of that commit. A package that cannot name its
# commit is not built, and one that fails its check is not an image.
FROM builder AS package
COPY --from=web /app/packages/web/dist /app/packages/web/dist
COPY . /app
ARG LGR_COMMIT
ARG LGR_COMMIT_DATE
ARG LGR_COMMIT_DIRTY=true
RUN bun run build:server && bun run check:package

# ── runtime: what production serves ──
# The package and the runtime, as a master's home has them (scripts/assemble-server-home.ts), under
# /app: `package/` and `chrome/`. Not the supervisor, not the bundled database, not the bundled
# Bun: the cluster restarts the process, the database is its own StatefulSet, and Bun is this
# image's pinned base. Started the way the supervisor starts it (packages/server/src/config.rs,
# `api_spec`): `bun <package>/app/server.js` in the package's directory, with the UI root, the
# uploads directory and the PDF browser named. ⚠ Nothing below copies from the build context.
FROM base AS runtime
COPY --from=pdf /pdf/chrome /app/chrome
# Last, because it changes with every commit: nothing below this line is more than metadata.
COPY --from=package /app/dist/lgr-server /app/package

# Production by default (S-24, #920): every production-only guard reads NODE_ENV (requiredSecret's
# refusals, CORS's dev origins, `Secure` cookies, the API docs), so a global started without
# lgr-config's NODE_ENV booted as development. ⚠ Never in a build stage: `deps` and `web` need
# devDependencies.
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV LGR_UI_ROOT=/app/package/ui
ENV UPLOAD_DIR=/app/uploads
ENV PUPPETEER_EXECUTABLE_PATH=/app/chrome/chrome-headless-shell
EXPOSE 4001

WORKDIR /app/package
# Not root (S-10). The app runs as the base image's own `bun` user (uid 1000), which owns nothing
# under /app, so the code cannot be rewritten by the process that serves it (what made S-27 a
# write into the whole container). It writes to /app/uploads (the volume, owned by uid 1000), /tmp
# and its home, and the Deployment mounts the root filesystem read-only.
USER bun
# tini is PID 1 to REAP. Every PDF launches a Chrome whose helpers (zygote, renderer, crashpad)
# are orphaned to PID 1 when the browser exits, and Bun as PID 1 never waits for them: on
# 2026-10-23 the pod held 54 zombies after nine renders, six per render, cleared only by the next
# restart (the same image in a container of its own: 30 after five renders without tini, 0 with it).
# ⚠ No `-g`: tini forwards SIGTERM to the server alone, which stops by its own hook (unified.ts:
# the fiscal devices, the work in flight). A group signal would reach every Chrome it started too.
# `PUPPETEER_CACHE_DIR` (set in `base`, for the install) names nothing in this image: the browser
# is named outright, above.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "/app/package/app/server.js"]
ARG LGR_COMMIT=unknown
LABEL lgr.target="runtime" lgr.commit="${LGR_COMMIT}"

# ── ops: the workspace, for production's jobs and scripts ──
# What every image was until the package: the repository on its dependencies and the built SPA.
# A scheduled job names its own command and directory (`bun scripts/…` in /app); the idle pod
# runs this image's default, which only waits, and a script is run INTO it (`kubectl exec`).
# ⚠ It never serves: no Service selects its pod, and its command is not the server's.
FROM deps AS ops
COPY --from=web /app/packages/web/dist /app/packages/web/dist
# Last, because it changes with every commit: nothing below this line is more than metadata.
COPY . /app

ENV NODE_ENV=production
WORKDIR /app
USER bun
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
ARG LGR_COMMIT=unknown
LABEL lgr.target="ops" lgr.commit="${LGR_COMMIT}"

# ── source: the workspace started as a server (the default target) ──
# Every image was this until 2026-12. Kept as what a build that names no target makes, because two
# things still start the server from source: the local compose stack (`docker-compose.yml`) and
# the field lanes' throwaway global. ⚠ Not production's: `scripts/deploy-prod.sh` builds
# `runtime` and `ops` by name and refuses to push an image whose `lgr.target` is another.
FROM ops AS source
ENV HOST=0.0.0.0
EXPOSE 4001
WORKDIR /app/packages/api
CMD ["bun", "run", "start"]
LABEL lgr.target="source"
