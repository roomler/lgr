---
paths:
  - "packages/server/src/launchd.rs"
  - "packages/server/src/keychain.rs"
  - "packages/server/src/pointer.rs"
  - "packages/server/src/service.rs"
  - "packages/server/packaging/macos/**"
  - "scripts/macos-service-lane.sh"
  - ".github/workflows/server-macos.yml"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The server on macOS

Part of [`nodes.md`](../nodes.md), the rule of its area: the server under launchd: its two LaunchDaemons, a stop, a restart, what is counted as a crash, the Mac's CI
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
