---
paths:
  - "packages/desktop/installer/**"
  - "packages/desktop/src-tauri/src/till_object.rs"
  - "packages/desktop/src-tauri/tauri.conf.json"
  - ".github/workflows/desktop-installer.yml"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The per-machine installer of LGR Desktop

Part of [`nodes.md`](../nodes.md), the rule of its area. Built: [`docs/history/nodes.md`](../../../docs/history/nodes.md), FR-20.142 (B59, #1290).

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
- ⚠ **`previous\` is changed one file at a time, never by renaming the folder**: a till that went back runs X from there.
- ⚠ **Never run `test-installers.ps1` without `-BuildOnly` on a PC**: it installs and removes LGR Desktop for real. It refuses outside a CI runner.
