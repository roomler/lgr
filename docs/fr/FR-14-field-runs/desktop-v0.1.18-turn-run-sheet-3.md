# Run sheet: LGR Desktop 0.1.18 in the field, third run: the turn's install on the mended bytes (FR-20 B56, #1287)

Written before the run (2026-12-21), for the third part of the 0.1.18 entry in the field-verification log of
[FR-14](../FR-14-lgr-desktop-app-server-mode.md). The first sheet,
[desktop-v0.1.18-turn-run-sheet.md](desktop-v0.1.18-turn-run-sheet.md), still holds every step's pass rule. This
sheet says what changed, what runs again, and what stands.

## Why a third run

The second run passed the turn's steps (a) to (f) on real tills, but #999's rollback lane was red: on 0.1.18 the
Overview's Install button never installed (#1470). PR #1472 (master `32a0e5198`) mends it: the command's body runs
off the async runtime, its `installing` flag is cleared on every way out, a panic inside an install is a failed
attempt (with its backoff), and the update loop catches a panic per tick. The install path changed, so the draft is
new and its bytes are tested again.

## What runs

- **N**: desktop 0.1.18, a NEW draft dispatched from master `32a0e5198` (run 50826146900, `draft=true`,
  windows-linux). Its bytes are staged on the build host and checked against GitHub's digests before anything boots.
  The draft of the second run is deleted.
- **N-1**: desktop 0.1.17 as published, from its staged folder (its per-user installer and `.sig`, each checked
  against the release's digests).
- **Y**: THROWAWAY builds, never merged: master `32a0e5198` plus one commit (branch `vmtest/desktop-0.1.999-d18c`)
  that panics before the UI while a marker file `vmtest-crash-loop` sits in the app's local data folder, and is an
  ordinary build of `32a0e5198` without it. Two versions, each dispatched `draft=true`, `platforms=windows`, signed
  with the release key: `0.1.999` (run 50826664035) and `0.1.1000` (run 50826965404). Both drafts and the branch
  are deleted when the run ends.
- **The hub**: NOT production, and the same as in the second run: a lab master (`shop-ubuntu-linked` at Full,
  `--only setup`, `--keep`) on the test build of LGR Server from `21dcb5d37`, linked to a throwaway global
  (global-eph, image `vmtest-lgr:21dcb5d37add-testkeys`) that offers each desktop version (`offer-desktop`). The hub's
  code is not what changed.
- **The tills**: two Windows 11 guests of that shop, each on N-1's per-user installer. Till A has no device. Till B
  carries the shop's Eltrade (the simulator behind its COM1).

## Part 1: the lanes, against N's own bytes

The gate of the second run (`run-gate0118b.sh`, harness `a556bc6c`), with a new label so every cell runs again:
#999's lane `desk-rollback-win11` first (8 of 8: install, enroll, good-update, keep, crash-loop, rollback, reported,
refused, with `0.1.999` as its crash build), then the four desk cells, the two corporate cells and the four shops.
It shares the lab with a server gate: each cell takes the lab lock before its waits and lets it go when its
processes have exited, then pauses. The table and its expected failures (only
`win11-corp/nsis/user@zeus#install`, roomler/lgr-deploy#148, unless a new one has its issue) are attached to the
draft, each signed with the field-run key.

- Pass: `keep` installs `0.1.999` by one press of the Overview's Install button, and the lane is 8 of 8; every other
  cell as in the second run.
- A red `keep`, `crash-loop` or `rollback` stops the run: N is not releasable.

## Part 2: the turn, short

Only the steps whose path changed run again: (d) and (e). The tills reach N from N-1 by the legacy path first
((f)'s path; watched, not judged again).

**(d) The installer the shell launches.** Global offers `0.1.999`. Till A alone asks (its own automatic update on,
Till B's off).
- Pass, as in the first sheet: `turn-state.json` holds the turn at `confirmed`, then `installing` with the
  installer's process id and start time (`installers`) before the installer runs; that process is `0.1.999`'s
  per-user installer; A comes back on `0.1.999`, says `started`, then `verdict: passed`; the hub's turn goes
  `asked` → `confirmed` (sealed) → `installing` → `started` → ended (passed).

**(e) A forced failure, and the way back.** Till B, the marker in place, asks for `0.1.999` (A has passed it).
- Pass, as in the first sheet: the start guard counts the crash loop (the harness's task starts the app each time)
  and goes back to N by its kept installer, kept in `turn-state.json`; B comes back on N; the turn ends with
  `verdict: back`; the rollout of `0.1.999` STOPS in the shop; B refuses `0.1.999` from then on.
- **The admin's *End this till's turn*, when a way back cannot run** (not made in the second run). Global offers
  `0.1.1000`. Till A takes it first (a good install). Then Till B, its marker in place and its kept installer of N
  made invalid (its bytes overwritten, the `.sig` kept), takes its turn and installs `0.1.1000`, which crash-loops.
  - Pass: the start guard refuses to go back with an installer that does not verify, and reports the crash loop
    (`ReportOnly`); B's turn stays held, and B's device stays refused (`409 till_updating`); after 15 minutes with
    no word, the Administrator's *End this till's turn* is taken (with its reason), the turn passes on, and B's
    device STAYS refused; B gets no new turn (`turn_ended`). Then the marker is removed and B starts on `0.1.1000`:
    its word naming the ended turn is answered `acted: false`, and B's device prints again.
  - If the start guard behaves otherwise, the evidence is kept and the step is recorded as it happened.
- NOT RUN again, with the reason of the first sheet: the verdict `failed` and the way back's own second question
  (B57's check after an update).

## What stands from the second run

(a), (b), (c) and (f): the hub's side of each did not change, and the till's side runs through the update loop and
the bridge, not the Install button. They stand unless the lanes show a change in that path.

## Cleanup

Every guest of the run destroyed, the global-eph run down, the test images kept (`GE_KEEP_IMAGES=99`), the lab lock
released, the throwaway drafts and their branch deleted.
