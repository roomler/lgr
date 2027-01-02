---
paths:
  - "packages/desktop/src-tauri/src/start_install.rs"
  - "packages/desktop/src-tauri/src/install.rs"
  - "packages/desktop/src-tauri/src/main.rs"
  - "packages/desktop/src-tauri/src/told.rs"
  - "packages/desktop/src-tauri/src/keeper.rs"
  - "packages/desktop/src-tauri/windows/installer-hooks.nsh"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: An install at the shell's start

Part of [`nodes.md`](../nodes.md), the rule of its area. The turn itself: [`the-turn.md`](the-turn.md). Built:
[`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.131.

- ⚠ **`main.rs#open_the_till` is the one place that opens the window and the bridges at a start.** `setup` never does it itself: an
  installer would close a port on a receipt. What else can open one meanwhile looks at `start_install::GATE` (`open_lgr_blocking`,
  `start_registered_services`); a new way to open the window or a bridge does too.
- ⚠ **`open` runs however the install ends**, a panic too (`conclude`, tested without an app). A wait of the start is held by the clock
  (`within`), never by the call's own time-out: a proxy lookup, PowerShell, a disk and `CreateProcess` have none. A new step goes
  inside `WAITS.all`; what must be written before the till opens goes in `before`.
- ⚠ **The till and the installer never both have the machine** (`First`): whichever comes first. ⚠ `First::is` takes it: asked before the
  installer runs, an installer that cannot start, or is slow to, leaves no till at all (`spawn_for` only looks then). The shell ends an installer only right
  after its spawn, before the disk is written (`spawn_installer_if`): later, only the keeper does, which has the file to put back.
- ⚠ **A till that misses at its starts must fall back** (`StartsMissed`): said `startInstall: true` for good, the cloud never updates it. A
  new end of a start is `End::Missed` unless somebody's word made it.
- ⚠ **A shell never waits beside its installer: it leaves** (`keeper.rs#leaves`, #1752). It runs from the file the installer replaces, and
  Tauri's passive installer (`/P`) then asks "Abort, Retry, Ignore" for good; the silent one (`/S`) skips the file and says 0. So the look comes
  before the start guard, again after a wait for another shell (`alone`), and first in `setup`. Nothing slow goes before it.
- ⚠ **A plugin's callback may run before `setup`** (`second_start`): `try_state`, never `state`. A panic there ends the process.
- ⚠ **Every new way to start an installer starts the keeper BEFORE it** (`begin_ahead`), and says right after the spawn whether one runs (`settle`: a
  keeper that had left is begun again, one without an installer is ended). What must be on disk for the next start goes before the spawn too: the
  installer closes the shell within 0.4 s, and begun after it the keeper was missing in one of two runs. Ahead, it shows nothing until it sees the installer.
  The keeper's file never has the app's name, by which the installer closes it, and the keeper presses Retry, never Ignore.
  Always `/P`, the way back too: under `/S` nothing asks, and a file in use is skipped (22 of 22 with somebody opening the till again).
- ⚠ **The keeper never gives up** (`Watch`): a file it cannot put right is tried again until a till runs, behind the word to the person too. A
  restart of the computer does not mend a torn file, so no text may promise that. `leaves` only where the build installs by itself.
- ⚠ **`windows/installer-hooks.nsh` is what protects a till whose shell is older than the keeper**: from its handle on (it reads, and lets others
  only write) nobody can start the app, and only then is it closed. It rests on tauri-bundler's template (close, 500 ms, `File`): read that again
  when the Tauri CLI is bumped. A handle that is not let go in every end keeps the app shut while the installer's window stands.
- ⚠ **A kept installer that fails our own signature is thrown away where it is found** (`sound_bytes`, `kept_sound`): the loop fetches only
  what is not kept. Never for Windows' check, which may only have failed to run.
- ⚠ **`fetch_ahead` counts before it begins, and believes only the disk** (`Fetches`, `kept_whole`): else 42 MB every 15 seconds.
- ⚠ **The pages name a restart only where one installs** (`updateWait.startInstall`, `update.start.next`).
- ⚠ **A yes that comes late is kept at `asked`** (`within`'s `late`, a rendezvous): dropped, it holds the shop's turn for 2 minutes.
- ⚠ **`start_tried` is written with the step `installing`, in one write, before the installer** (`begins_at`), and is never cleared: a
  newer version is another name. Without it a till whose installer does not take installs at every start.
- ⚠ **`due` is the whole list of what forbids it.** A new state of the shell in which a version must not install goes there.
- ⚠ **`startInstall` is said only where a start will install** (`installs_at_start`): the cloud then gives that till no other moment. Said
  by a till that will not, it never gets an update.
- ⚠ **What a report says of the till that can change with no new connection goes in `told.rs#Said`** (#1740), never on a list of
  "this moved" in `main.rs`: a fetched version that began to wait was told at the next connection alone. Every report is
  made and noted there (`compose`, `ends`), one made outside `report_to_hub` too, or the reporter says it twice or never again. A failed report
  counts as unknown to the hub, never as not had. A report of a change goes on a thread of its own, one at a time.
  Its `seq` is drawn inside `compose` and nowhere else (#1745): two at once else leave the hub with one and the till believing the other.
- ⚠ **Never `keep_snapshot` at a start**: it looks at the page for up to 5 seconds, and nothing has worked yet.
- ⚠ **`fetch_ahead` never runs with the running version on trial**: the installer kept as fetched is its own until it is proven.
