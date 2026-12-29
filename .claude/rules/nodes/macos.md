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

## On macOS (FR-20.141)

- ⚠ Never `kickstart -k`, `bootout` or `ExitTimeOut` for a stop that must be seen through: launchd caps the limit at 60 s, whatever the
  plist says, and then kills. The helper asks with `launchctl kill SIGTERM`.
- ⚠ A child outlives a killed supervisor (it is a session of its own, and launchd ends one group): `clear_leftovers` runs first.
- ⚠ `std::env::current_exe()` names the link there. A path of the running version comes from `install::this_exe()`.
- A rule of an update is never written for macOS: `launchd.rs` answers with an `Observed`, `helper.rs` judges it.
- ⚠ The keychain's secret is made once and never again: a new one opens no key sealed before. `service uninstall` leaves it, as the data.
  It is bound to a user id: an account made again under another id is refused, and the server says its key does not open.
- `cfg(unix)` is macOS too. What asks systemd says `target_os = "linux"`.
- Lint it from any PC: `cargo clippy --target aarch64-apple-darwin --all-targets`, with a stand-in for `CC_aarch64_apple_darwin` (nothing is
  linked). The tests need a Mac: `gh workflow run server-macos.yml --ref <branch>`, ten times a Linux minute.
