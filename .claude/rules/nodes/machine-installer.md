---
paths:
  - "packages/desktop/installer/**"
  - "packages/desktop/src-tauri/src/till_object.rs"
  - "packages/desktop/src-tauri/src/outside.rs"
  - "packages/desktop/src-tauri/src/beside.rs"
  - "packages/desktop/src-tauri/src/login_item.rs"
  - "packages/desktop/src-tauri/tauri.conf.json"
  - ".github/workflows/desktop-installer.yml"
  - ".github/workflows/desktop-msi.yml"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The per-machine installer of LGR Desktop

Part of [`nodes.md`](../nodes.md), the rule of its area. Built: [`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.142 to FR-20.145 (B59, #1290).

- ⚠ **A fragment that no `featureRefs` names is left out without a word**, and that MSI installs over a till that sells. `check-msi.ps1` reads the MSI
  that ships (actions, order, the DLL's C runtime and signature): the release ends without it. A new action goes into its list too.
- ⚠ **As SYSTEM the installer writes, moves and removes files only in a folder of its own under Program Files** (`folder.rs#under`, asked by each
  such action itself), and one line in HKLM. It reads one file elsewhere, the shell's `runs-previous` in `%ProgramData%`, and follows no link there
  (`in_use.rs#read`), nor waits for a program that holds that file: `CreateFile` would, without an end. A new action that touches a file asks `ours()` first; one that needs another folder is a design question, not a line.
- ⚠ **The actions are an install's and an uninstall's, never a repair's**: every condition ends in `NOT Installed`, and `check-msi.ps1` reads each.
  ⚠ A test of a repair is `msiexec /i … REINSTALL=ALL`: `/f` hands no property over, so it is green whatever the conditions say.
- ⚠ **INSTALLDIR comes from the registry of the ACCOUNT that installs** (Tauri's template), so `SameFolder` sets it to where X is, before the folders
  are settled. An X outside Program Files, or a first install there, is refused in words with nothing changed.
  ⚠ The per-user build's uninstaller leaves its folder in that registry, and it beats an `INSTALLDIR=` on the command line. So that folder counts
  only while a program is in it (`folder.rs#choose`): then the words say to uninstall that build first, and after that Y goes to Program Files.
- ⚠ **An immediate action has the rights of whoever started the installer**, and Windows asks for more only later. So a double click cannot ask a shell,
  an administrator's neither, and is refused with the way to do it (`ask.rs#could_not_ask`; read, not seen: a runner has no double click). A first install asks nobody and takes a double click.
- ⚠ **What a cut of the power needs is flushed before X is removed** (`keep.rs#on_disk`, `RegFlushKey`), and Y's file right after it is there
  (`KeepWhole`). A file may still have its name and hold zeros: what counts as a program is asked of `keep.rs#is_program`, and in the line for
  the next sign-in of `findstr`, never of the name alone (it sees the beginning: a file whose end alone is zeros starts nothing there, and Y run
  again, or a double click in `previous\`, mends that till). The runner ends `msiexec`, which loses
  nothing that was written, so no test there goes red without it. The unit tests see the calls.
- ⚠ **Every MSI build needs the DLL first** (`cargo build --release` in `packages/desktop/installer`, static CRT), and the release signs it BEFORE the
  bundler takes it in. `desktop-msi.yml` builds that MSI unsigned around the real shell: read it after a change of the shell's end.
- ⚠ **A shell from before this block acknowledges nothing** and is taken for none after 5 seconds: the installer goes on over a till that sells, as it did.
- **A till with such a yes is in its turn for a device too**: none is moved onto it (`till-yes-end.ts#yesesAloneOf`), and a new way to move one asks that.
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
- ⚠ **A program never asks Windows for the version at its own path**: the loader answers from the image in memory, so a shell whose file was replaced
  finds itself there and never starts the new one. `rollback::file_version` reads the file's bytes. No stand-in shows this, `desktop-msi.yml` does.
- ⚠ **The new shell is started before the old one leaves, never the other way round**, and waits for its end: a program that does not start
  must leave a till that runs. An installer this shell only missed (`Missed`) restarts nothing.
- ⚠ **Files are changed or the till sells, never both, and one word decides it**: the installer's `begins` against the shell's `take_back`. A new
  action that changes anything comes after `KeepPrevious`, which says `begins` first. A word that cannot be read counts as files that change.
- ⚠ **`ask::BEGINS` and `ask::CHANGES` are measured** (`test-installers.ps1`, "on a slow PC": 7 s to the first change and 21 s of
  changes with 40 MB under four times the work the runner has cores for; 1 s and up to 9 s when idle, 8 of them the registry's flush).
  The first may be too short, never too long; after the second a person is only told, and the till stays shut.
- ⚠ **Windows goes on with an install that was cut off, with the properties it had**: `WIX_UPGRADE_DETECTED` stands again, so the shell is asked again.
  Y's own file may be there by then: with a kept program beside an `.old` or a `.first`, X is kept already and nothing is copied. ⚠ Only when
  `.by` holds this installer's own ProductCode: a cut before the commit leaves those files for the next version's installer to find.
- ⚠ **`undo` changes nothing while no program is installed**: the kept one is all that till has, and its line for the next sign-in stays too.
- ⚠ **Never start `previous\` from a shell that runs**: an X from before B59 waits for nobody, hands over to that shell and ends. The shell starts
  itself again, and its start guard does it (`beside.rs`).
- ⚠ **`current_exe()` may be `previous\`**: whatever is written down for a later start (the login item) takes `outside::installed` of it.
- ⚠ **The per-user build's uninstaller takes the sign-in entry with it and leaves `settings.json`**, so a start writes the entry its settings ask for
  where it is missing (`login_item.rs`). Never over Windows' own switch (`StartupApproved`, which outlives the entry) or a policy, and never that
  switch itself: only a save of the settings does. What cannot be read counts as switched off. A debug build writes none.
- ⚠ **Whoever starts the version in `previous\` writes `in_use.rs`'s file first**, an X from before this block too, which writes none itself: else
  the next installer keeps the version that failed in its place. It names two lengths, the kept file's and that of the installed one that failed:
  it is of that failure alone, and a later version that fails is said anew.
- ⚠ **`previous\` is changed one file at a time, never by renaming the folder**: a till that went back runs X from there.
- ⚠ **Never run `test-installers.ps1` without `-BuildOnly` on a PC**: it installs and removes LGR Desktop for real. It refuses outside a CI runner.
