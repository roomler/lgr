---
paths:
  - "packages/server/{packaging,wix}/**"
  - "packages/server/{Cargo.toml,Cargo.lock,rust-toolchain.toml,pdf-browser.lock.json,runtime.lock.json}"
  - "packages/server/src/{preflight,msi,install,service,config,main,desktop_releases,build_kind}.rs"
  - "packages/desktop-ui/**"
  - "packages/services/src/biz/desktop/release-*"
  - "packages/reporting/src/pdf/base.pdf.ts"
  - "packages/tests/src/unit/pdf-browser.test.ts"
  - "packages/tests/src/unit/server-image.test.ts"
  - "packages/tests/src/integration/server-image.flow.test.ts"
  - "scripts/build-server.ts"
  - "scripts/check-package.ts"
  - "scripts/fetch-pdf-tools.ts"
  - "packages/server/pdf-tools.lock.json"
  - "scripts/lib/server-package.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: Server packages, builds and desktop releases

Part of [`nodes.md`](../nodes.md), the rule of its area: server bundle build, MSI and .deb installers, preflight floors, static CRT, PDF Chrome lock and sandbox, desktop updates through the master, desktop local mode retired
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## The server package (FR-20.25/FR-20.26, plan step P0b-9)

- ⚠ **`Bun.build` inlines `process.env.NODE_ENV` as "development"**, even with `env: 'disable'`: every
  production guard compiles to false (the bundle STARTED with no `JWT_SECRET`). Server code is only ever
  bundled through `serverBuildOptions()`, which defines it to itself.

- ⚠ **A bundle has nothing beside the source.** An asset is IMPORTED: CSS/text `with { type: 'text' }`,
  a binary `with { type: 'file' }` resolved against `import.meta.dir` (relative once bundled), data as a
  JSON import. Never `readFileSync(new URL('../x', import.meta.url))` or `createRequire().resolve()`:
  every PDF failed with ENOENT on `assets/markdown.css`. One file cannot be imported as text AND as code
  in one bundle ("No matching export").

## Desktop: local mode retired (2026-09-29, FR-14.34)

- ⚠ **`packages/dal` and `packages/dal-mongo` stay.** `DalBackend` is now the single member
  `'mongo'`, and `packages/tests/src/dal/` keeps all 70 repository test bodies — they exercise the
  `dal` INTERFACE, not `dal-mongo`, which is why they are not redundant with the integration
  suites. The directory was renamed **`dal/parity/` → `dal/repos/`** (`*.parity.test.ts` →
  `*.repo.test.ts`): with one backend, "parity" named nothing.

- ⚠ **`desktop-ui` is now in `bun run build`.** That is the point: it was NOT built before and
  bit-rotted unnoticed — a deleted view broke it from 2026-08-22 to 2026-08-26. Its five views are
  placeholders until FR-14.30–14.33.

- The sidecar's `admin` / `admin123` default account and its `'lgr-dev-secret'` token signing are
  gone, along with the release-notes line that published the password. ⚠ `lgr-dev-secret` still
  exists in `packages/config` as the **dev-only** JWT fallback that is fatal in production (S-02) —
  that is a different thing and stays.

- ⚠ The `SQLite Type` columns in `docs/models/**` are **historical** and nothing implements them.
  The per-entity `## SQLite Schema` sections, which cited deleted files, were removed; the table
  columns were left alone rather than risk mangling 49 reference docs by script.

## A master prints with its own Chrome (2026-10-25, FR-20.25)

- **Without one the master starts, warns, and prints nothing** (503). It never falls back to another
  Chrome.

- ⚠ **Never the machine's Edge or Chrome.** A Windows browser with an update pending
  (`new_msedge.exe` beside it, which is how an update waits while anyone has the browser open)
  swaps and RELAUNCHES itself on start. Puppeteer sees "Failed to launch the browser process:
  Code: 0", and the relaunched headless browser runs on with nobody to close it, three per PDF.
  74 were left behind by a handful of test renders on 2026-10-25.

- ⚠ **`packages/server/pdf-browser.lock.json` pins the unpacked TREE** of each platform (every
  path and its sha256), not the archive, and the fetch refuses anything else. After a puppeteer
  bump, `unit/pdf-browser.test.ts` fails until `--update-lock` is run and its four digests
  reviewed.

- ⚠ **In the image an explicit `PDF_CHROME_NO_SANDBOX` always wins over the default, `0` included**
  (`config/api.env` first, then the container's own environment, read only in the image). `0` is how an
  operator whose host grants the namespace keeps the sandbox, so never fold it into "unset"; an empty
  value is unset. `chromeArgs()` turns the sandbox off for `1` only, and as root whatever is set.

## A Windows server's PDF tools (FR-20.88, B33)

- ⚠ **A bump of `packages/server/pdf-tools.lock.json` follows the cloud's reader** (`Dockerfile.ocr`), then
  `bun scripts/fetch-pdf-tools.ts --update-lock`. A fixture of `fixtures/pdf-reading/` that then reads
  differently is a finding about the build: never adjust the fixture or its text. A text layer is held to the
  character, a scan to the facts (`helpers/scan-reading.ts`): the paper's, or the cloud's own misreading of one,
  which `unit/scan-reading.test.ts` lists. Each number counts as it is written.
- ⚠ **A scan's ruled lines are painted over before tesseract reads it** (`scan-rules.ts`, #1529): `--psm 6` never
  looks for them, and read every line of a ruled table as other figures. Two copies, the same to the byte
  (`ocr-server/src`, `services/biz/doc-import`): change both, and rebuild the sidecar (`deploy-prod.sh --ocr`).
  What it may take and what it must leave: [`files.md`](../files.md).
- ⚠ **The lock pins all of `tools/` (`tree`) and all of `licences/pdf-tools/` (`texts`)**, each by one digest: after
  any change of a part run `bun scripts/fetch-pdf-tools.ts --update-lock`. A part under the Apache licence whose
  package leaves its project's NOTICE out names it as `notice` (lerc).
- ⚠ **A library is pinned with what loads it, and with its licence.** The fetch reads every import table and
  refuses a DLL that neither `tools/bin/` nor a clean Windows has: the build machine has more. A part under
  the GPL, the LGPL or the MPL names its `source`, which ships in `licences/pdf-tools/source/`.

## Desktop updates through the master (2026-10-25, FR-20.56, plan step P2-7)

- ⚠ `current.json` names a version only once every file is whole, at its listed size.
  `release-cache.ts` serves only listed release files at their recorded size, inside the
  directory. A part-file or a leftover is never served.
- ⚠ **A master serves the way back by version** (#1471, B57 step 4): a till fetches the installer of the version it
  runs from its hub before it installs another (`install.rs#keep_the_way_back`). Global names the published releases
  before the offered one (`wayBack`, `DESKTOP_WAY_BACK_KEPT` = 2, from GitHub's list of releases: no draft, no
  prerelease), and the supervisor keeps each one's Windows updater installer and `.sig` in its own version's
  directory BEFORE it switches `current.json`, so no till is offered a version while its way back is not here.
  `cachedFile` serves only a version `current.json` names (`version`, `previous`, `wayBack`). Global leaving `wayBack`
  OUT (GitHub could not be asked) keeps the ways back kept; never send an empty list for an error, which drops them.
  lgrai.app serves any published release by version from GitHub, so a draft or a throwaway build has no way back there
  either.
- ⚠ **Neither side waits long for the ways back** (#1471, mend 1). Global lists them within
  `DESKTOP_WAY_BACK_BUDGET_MS` (8 s), every GitHub call cut at its end, and past it leaves `wayBack` OUT: with cold
  caches they are GitHub calls one after another, and the supervisor's request gives up at 30 s (`https.rs#TIMEOUT`),
  the release with it. The supervisor's switch waits for them `WAY_BACK_BEFORE_SWITCH` (3 min) at most; what is not kept
  by then is fetched right after it and `current.json` is written again to name it once whole, a way back kept before
  staying named throughout. Only `windows-x86_64` (`DESKTOP_WAY_BACK_TARGETS` / `WAY_BACK_TARGETS`): only its crash
  loop re-runs a kept installer (`install.rs#rollback_tail`). The count and the targets are mirrored in TS and Rust:
  change both together.

## The server packages (2026-10-25, FR-20.10, plan step P1-7)

- ⚠ **`lgr-server.exe` is built with a static CRT** (`RUSTFLAGS=-C target-feature=+crt-static`), and a
  release step refuses an EXE that names the C runtime. The MSI runs the installer's own copy
  (`update install-bundle`) BEFORE any version, with its app-local runtime, is unpacked. server-v0.1.0
  linked it dynamically: the first field lane (vmtest T-3, a clean Win11) failed the install with 1603,
  STATUS_DLL_NOT_FOUND. The release runner has the runtime installed, so CI's own MSI install passed.

- ⚠ **The preflight looks for that runtime where `mongod` loads it** (`preflight::vc_runtime_in`): the
  version's `bin\` first, then System32, DLL by DLL. It used to look in System32 alone, so on a clean
  Windows the supervisor refused every start (exit 7, which the event log renders as "The storage
  control blocks were destroyed") while all three DLLs sat in `bin\`. Found by the same lane, on
  0.1.1's first build. `install::runtime_bin` answers for `installer\lgr-server.exe`, which has no
  `bin\`.

- **The installers refuse a machine below FR-20.13's floor, and install nothing** (AC 14, 0.1.2). The
  MSI runs `Preflight` from `lgr_server_msi.dll` (`src/msi.rs`, the package's `[lib]` cdylib, which
  compiles `preflight.rs` in as it is) as an IMMEDIATE action before InstallInitialize: the reason
  goes through `MsiProcessMessage` (a message box with a UI, the log either way). The .deb's
  `packaging/linux/preinst` mirrors the checks in shell, held equal by
  `preflight::tests::the_preinst_mirrors_the_checks`. A first install only, never an upgrade.

- ⚠ `preflight.rs` must stay a LEAF (no `crate::`): `msi.rs` compiles it on its own.

- ⚠ An EXE custom action could not say why: its failure is the installer's generic "a program run
  as part of the setup did not finish as expected".

- ⚠ **Memory is measured against `MIN_USABLE_RAM` (3.25 GiB), never 4 GiB.** A 4096 MB VM reads
  3.8 GB, so the old `>= 4 GiB` refused every 4 GB machine; the `master-ubuntu-4gb` lane found it.

- ⚠ **At start, the supervisor refuses only what makes running impossible or unsafe**
  (`preflight::blocks_start`: cpu, location, vc-runtime). Below the memory or disk floor it starts and
  warns. It used to refuse any failed check, so a master whose disk dropped under 20 GB free would
  have stopped at its next reboot.

- ⚠ The MSI creates the service with a deferred custom action, `service install --no-start`, and
  starts it with ServiceControl. `install` is idempotent (an upgrade runs it again).

- ⚠ The .deb's postinst never starts, stops or enables anything. `packaging/linux/lgr-server.service`
  must equal `service::systemd_unit` (a Rust test holds it).

- ⚠ A test that only prints a Cyrillic page passes without the font dependencies: fontconfig brings
  DejaVu Sans by itself, first in its own list of alternative fonts. The .deb DEPENDS on
  `fonts-dejavu-core` and `fonts-liberation` (never recommends them: `packaging/nfpm.yaml`). The
  release job's clean containers install it with `--no-install-recommends`, and each check there
  holds one thing. The package's control data, read with `dpkg-deb -f` BEFORE the install, holds
  both names: Depends names each as a package of its own, and Recommends is empty. The `dpkg -s`
  loop after the install holds Liberation only: it cannot fail for DejaVu there, so it never stands
  in for the control-data read. The page read-back holds that a Cyrillic page prints with its text
  and one of the two faces embedded.

- ⚠ **A hosted runner of this private repository has ~10-12 GB free on `/`, under the preinst's 20 GB**
  (#1298). Every install of the .deb on one was refused from 2026-12-12 to 12-19 (`LGR Server cannot run
  on this machine ... 11.8 GB free for /var/lib/lgr`), and `apt-get ... >/dev/null` hid it behind `dpkg
  returned an error code (1)`. The release's install jobs free the runner's unused toolchains first and
  print apt's output and `/var/log/apt/term.log` when an install fails. A new job that installs the .deb
  does both, and never lowers the floor to fit the runner.
