---
paths:
  - "packages/desktop/installer/**"
  - "packages/desktop/src-tauri/src/till_object.rs"
  - "packages/desktop/src-tauri/src/outside.rs"
  - "packages/desktop/src-tauri/src/beside.rs"
  - "packages/desktop/src-tauri/tauri.conf.json"
  - ".github/workflows/desktop-installer.yml"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The per-machine installer of LGR Desktop

Part of [`nodes.md`](../nodes.md), the rule of its area. Built: [`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.142 to FR-20.145 (B59, #1290).

- ⚠ **No release carries the fragment (`wix.fragmentPaths` in `tauri.conf.json`) before the shell answers it** (`ask::answer`): a shell that runs and
  does not acknowledge in 5 seconds is taken for none, and the installer goes on. The release must also build the DLL with a static CRT and sign it
  BEFORE the bundler runs, as the server's.
- ⚠ **A scripted action before `RemoveExistingProducts` needs an `InstallExecute` between them**, or the install ends with 2613. Its order is relative
  to Tauri's template: after a bump of the Tauri CLI, dispatch `desktop-installer.yml` and read the sequence it prints.
- ⚠ **What must come before anything changes is before `InstallValidate`**, not before `InstallInitialize`: Windows closes programs in between.
- ⚠ **SYSTEM's install does not end the user's program**, whatever the log says: the old one runs on beside Y's file. Nothing may count on it being ended.
- ⚠ **Both objects are in `Global\`, and for the shell's any error but "not found" reads as "there is one".** Making the installer's needs a right that
  only an elevated installer has: without it the install is refused with words, never let on.
- ⚠ **The installer's object is changed by compare-and-swap alone, and the shell never keeps it open** beyond one answer: while it is open it exists,
  and the shell could not see that the installer is over.
- ⚠ **What the shell does after "go on" rests on that object alone** (`outside.rs`): there, nothing is said and nothing printed; gone, the program on
  the disk is started, once a question. No word is decided before that look (`SETTLED`), or the till would sell for a second and then leave.
- ⚠ **The new shell is started before the old one leaves, never the other way round**, and waits for its end: a program that does not start
  must leave a till that runs. An installer this shell only missed (`Missed`) restarts nothing.
- ⚠ **Files are changed or the till sells, never both, and one word decides it**: the installer's `begins` against the shell's `take_back`. A new
  action that changes anything comes after `KeepPrevious`, which says `begins` first. A word that cannot be read counts as files that change.
- ⚠ **`ask::BEGINS` and `ask::CHANGES` are measured** (`test-installers.ps1`, "on a slow PC": 7 s to the first change and 7 s of
  changes with 40 MB under four times the work the runner has cores for; 1 s each when idle). The first may be too short, never too long; after the
  second a person is only told, and the till stays shut.
- ⚠ **Windows goes on with an install that was cut off, with the properties it had**: `WIX_UPGRADE_DETECTED` stands again, so the shell is asked again.
- ⚠ **Never start `previous\` from a shell that runs**: an X from before B59 waits for nobody, hands over to that shell and ends. The shell starts
  itself again, and its start guard does it (`beside.rs`).
- ⚠ **`current_exe()` may be `previous\`**: whatever is written down for a later start (the login item) takes `outside::installed` of it.
- ⚠ **Whoever starts the version in `previous\` writes `in_use.rs`'s file first**, an X from before this block too, which writes none itself: else
  the next installer keeps the version that failed in its place.
- ⚠ **`previous\` is changed one file at a time, never by renaming the folder**: a till that went back runs X from there.
- ⚠ **Never run `test-installers.ps1` without `-BuildOnly` on a PC**: it installs and removes LGR Desktop for real. It refuses outside a CI runner.
