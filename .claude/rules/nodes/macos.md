---
paths:
  - "packages/server/src/launchd.rs"
  - "packages/server/src/keychain.rs"
  - "packages/server/src/awake.rs"
  - "packages/server/src/pointer.rs"
  - "packages/server/src/service.rs"
  - "packages/server/packaging/macos/**"
  - "packages/server/{pdf-tools-macos,fonts}.lock.json"
  - "scripts/{fetch-fonts,lib/macho}.ts"
  - "scripts/macos-service-lane.sh"
  - "scripts/check-apple-installer-cert.sh"
  - ".github/workflows/server-macos.yml"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The server on macOS

Part of [`nodes.md`](../nodes.md), the rule of its area: the server under launchd: its two LaunchDaemons, a stop, a restart, what is counted as a crash, the package and its signatures, the Mac's CI
Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md). How it differs from Linux: [`docs/architecture/nodes.md`](../../../docs/architecture/nodes.md).

## On macOS (FR-20.147)

- ⚠ Never `kickstart -k`, `bootout` or `ExitTimeOut` for a stop that must be seen through: launchd caps the limit at 60 s, whatever the
  plist says, and then kills. The helper asks with `launchctl kill SIGTERM`.
- ⚠ A child outlives a killed supervisor (it is a session of its own, and launchd ends one group): `clear_leftovers` runs first,
  and ends the API before the database: a receipt that ends meanwhile is still written down.
- ⚠ `std::env::current_exe()` names the link there. A path of the running version comes from `install::this_exe()`,
  which follows the link once, at `main`'s first line. ⚠ Never `proc_pidpath` for it: the kernel may answer with another path of the same file.
- ⚠ The package sets the owner of what it made (the data folder, `keys`, `run`), not of all below it: no `chown -R`, and no owner or mode
  set through a link (`give_folder`). So run `service install` before `setup-token`, which gives its file to the owner of `keys/`.
- ⚠ launchd starts no helper with the service (systemd: `Wants=`). `update install-bundle` without `--start` starts it, and it waits for the
  version's first start (`helper.rs#wait_for_its_start`), however long. A service nobody has loaded is not one that is down.
- An account made again takes the id that owns the data, if it is free (`free_id`).
- Exits 7 and 8 (a wrong configuration, a refusal) are started again every 5 s, as on Windows: launchd tells no exit code from another.
- A rule of an update is never written for macOS: `launchd.rs` answers with an `Observed`, `helper.rs` judges it.
- ⚠ The keychain's secret is made once and never again: a new one opens no key sealed before. `service uninstall` leaves it, as the data.
  It is made before a LaunchDaemon is written: a boot without it would write the node key plain.
- ⚠ It is bound to a user id, which is the item's account. An account made again under another id is refused: the install says so, and
  the way out (`keychain.rs#anothers_word`): delete the item, move `keys/node.key` away, `service install`, register again. The data
  keeps the old id too, since an install gives only its folders: a person gives it to the new account, with the server stopped.
- `cfg(unix)` is macOS too. What asks systemd says `target_os = "linux"`.
- Lint it from any PC: `cargo clippy --target aarch64-apple-darwin --all-targets`, with a stand-in for `CC_aarch64_apple_darwin` (nothing is
  linked). The tests need a Mac: `gh workflow run server-macos.yml --ref <branch>`, ten times a Linux minute.

- The Mac is kept awake by an assertion of the service's process (`awake.rs`). ⚠ Never by a setting (`pmset`): a setting outlives a removal,
  and is a person's. What only a person can set (a power cut, FileVault) `status` says, asked of macOS at that moment.
- ⚠ **The service has a session of its own (`SessionCreate`), or no PDF prints on macOS 15** while somebody is signed in at the Mac: the
  browser finds that person's screen, AppKit asks for their window manager, and macOS ends a program that asks across users (SIGTRAP in
  `xpc_connection_set_target_uid`). A browser tried by hand prints: ask the service's own line, or a LaunchDaemon with the same keys.
- ⚠ **A changed LaunchDaemon counts from the Mac's next start**, or after `sudo lgr-server service install`, never from the update: launchd
  goes on with the definition it loaded, and `launchctl kill SIGTERM` starts that one again. The known good version's own helper writes both
  files at the start of its runs (`launchd.rs#keep_definitions`), a package at its install. So a version must run under the definition before it.
- ⚠ The helper writes none while another version is tried (`definitions_are_mine`), or it would take back a newer package's. It keeps the
  environment an administrator added (`LGR_SERVER_EXTRA_CA`) and no other key of theirs. `service install`, and so a package, keeps neither.
- ⚠ Whatever deletes the versions ends what runs from them first (`end_leftovers`): launchd ends a supervisor after 60 s, and its database runs on.

## The macOS package (FR-20.148)

- ⚠ **Nothing of a home is signed after it is assembled**: `HOME.json` counts its bytes, and a signature adds some.
  `assemble-server-home.ts --codesign` signs first (`sign-home.sh`). The package's checksum is taken after `stapler`, which changes it.
- ⚠ **Bun and `mongod` keep their vendors' signatures**, whose teams `sign-home.sh` pins (`mongod` ships unmodified, SSPL). A vendor
  that signs with another team fails the build: look why before you change the pin.
- One entitlement, for the PDF browser: `allow-jit`. ⚠ `disable-library-validation` is only for an ad hoc build, whose signature has no team.
- ⚠ The `.pkg` carries no LaunchDaemon and its scripts set no owner: `service install --no-start` does both, after `install-bundle`
  without `--start`. A first install runs `launchctl disable` before either, since launchd starts at the next boot whatever has a
  definition. `service install` enables what it starts (`launchd.rs#load`): a disabled service cannot be loaded. `--no-start` never does.
- ⚠ Removed with its data kept, the account stays too: the keychain's secret is bound to its id. Only `uninstall.sh --purge` takes the three.
- ⚠ **A pull request's Mac has no environment**, and its first step fails when it can read one of Apple's secrets. Name a new secret in
  that step too (`unit/macos-package.test.ts`).
- A pull request starts the two Macs once for each content of the package (`macos-wanted` in `server-release.yml`); each push that
  changes `packages/server/**` also starts `server-macos.yml`. So push without a pull request until the Linux part is green.
- ⚠ A Mac that fails is red in a green run, and `sign` goes on without its files: ask the jobs' outputs (`read`, `installed`), never `result`,
  which may say success of a job that was let fail. A rehearsal's page says "No macOS package"; a tag on it publishes none. Past its
  `timeout-minutes` a job may still end the run badly: the files are signed, and the tag then builds anew.
- A dispatch with `macos` off starts no Mac: for a day Apple cannot sign and a release cannot wait.
- Before a first signed run, and after a change of Apple's secrets: `gh workflow run signing-smoke.yml -f windows=false -f macos=false -f
  linux=false` looks at the installer certificate on a Linux, and prints nothing of it.
- ⚠ A page may leave Helvetica, Times or Courier out, and a Mac's own Helvetica made tesseract read a number as two. `tools/etc/fonts.conf`
  gives Liberation for them, from the home. Try a change of it on a Linux first (`FONTCONFIG_FILE=… pdftoppm`).
- ⚠ `macos-test` is two Macs, and the jobs of a matrix share their outputs: each says `success` under a name of its own (`oldest`, `newest`),
  and `sign` asks for both. A new macOS on GitHub's runners is a change of its `include` and of the guide's sentence, which a test compares.
- ⚠ **lgrai.app knows a Mac by its `User-Agent` alone** (`https.rs#agent`, `server-release.service.ts#askerOf`): change both together. What
  another platform is answered never changes for a Mac's sake, and a release without its build is told to it (`updates.rs#without_ours`).
- ⚠ An update's signatures are asked by `signatures.rs#verified`, the one way to install what a server downloads or `update apply` is given,
  the same code on Linux and on a Mac. A package's `install-bundle` asks none: Apple's installer asked the package's.
- What only `test-install.sh` can ask of a Mac, `unit/macos-package.test.ts` holds it to asking: a print taken out there is green on a Mac.
- Every file of a home is readable by all (`check-pkg.sh`): installed it is root's, and the service is another user.
- A bump of the PDF tools is a bump of both locks (`pdf-tools.lock.json`, `pdf-tools-macos.lock.json`), then
  `bun scripts/fetch-pdf-tools.ts --update-lock --target macos-arm64`.
