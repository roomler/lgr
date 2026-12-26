# Run sheet: LGR Desktop 0.1.18 in the field: the turn on real tills (FR-20 B56, #1287)

Written before the run (2026-12-21), for the field-verification log of
[FR-14](../FR-14-lgr-desktop-app-server-mode.md) (desktop-v0.1.18). The protocol it checks is
[the turn's protocol](../../architecture/the-turn-protocol.md); its section numbers below are that page's.

## What runs

- **N**: desktop 0.1.18, the DRAFT dispatched from master `21dcb5d37` (run 50757234919, `draft=true`,
  windows-linux). Its bytes are staged on the build host and checked against GitHub's digests before anything boots.
- **N-1**: desktop 0.1.17 as published (its per-user installer and `.sig`, checked against the release's digests).
  0.1.17 has no turn protocol: a shell from before the turn (section 8).
- **Y**: a THROWAWAY build `0.1.999`, never merged: master `21dcb5d37` plus one commit (branch
  `vmtest/desktop-0.1.999-d18`) that panics before the UI while a marker file `vmtest-crash-loop` sits in the
  app's local data folder, and is an ordinary build of `21dcb5d37` without it. Dispatched `draft=true`,
  `platforms=windows`, signed with the release key. One build serves both offers the run needs: a good install
  (no marker) and a crash at start (marker). Its draft and branch are deleted when the run ends.
- **The hub**: NOT production. A lab master (`shop-ubuntu-linked` at Full, lgr-deploy vmtest, `--only setup`,
  `--keep`): a TEST build of the server package from master `21dcb5d37` (`LGR Server`, `test_keys`), linked to a
  throwaway global (global-eph, image `vmtest-lgr:21dcb5d37add-testkeys`) that offers the desktop versions
  (`global-eph.sh offer-desktop`); the master keeps the newest and offers it to its tills. Both tills are of the
  org moved onto the master, so the master is their hub and writes their rollout record (`desktoprollouts`).
- **The tills**: two Windows 11 guests of that shop, each on N-1's per-user installer, automatic updates off
  (the driver's), so the run decides when each checks. **Till A** has no fiscal device. **Till B** carries the
  shop's Eltrade (the simulator behind its COM1).
- **Evidence**, kept per step with UTC stamps: the master's `desktoprollouts` documents (`turn`, `waiting`,
  `passed`, `failed`), its `desktops` rows (`appVersion`, `updateRequestedBy`), its API's status `tillTurn`, each
  till's `turn-state.json` and `lgr-desktop.log`, and its processes.

## The steps

Each step states what passes; a step that fails stops the run there (evidence kept, nothing worked around).

**(f) A legacy till updates as before** (section 8). Global offers N; the master keeps it. Both tills (0.1.17)
check for an update.
- Pass: the first manifest request answered with N gives that till the legacy hold (`turn.legacy: true`); the
  other's manifest is answered 204 while the hold stands; the first installs N and comes back on it; its report of
  N with `seq` ends the hold as passed; the second then gets N and installs it the same way. Both run N.
- This is the legacy half of (a): two 0.1.17 tills never install at once.

**(a) Two tills never install at once** (sections 2 to 4). Global offers Y; the master keeps it. Both tills (N,
from (f), so each keeps N's installer as its way back: `wayBack`) check for it.
- Pass: one till's first question is answered `yes` and the other's `turn_held` naming it; the holder's second
  question is answered `yes`; it says `installing` (`ack: true`), installs, and says `started` of Y; only then does
  the other till get a turn. At no moment do both tills' records show an installer.

**(d) The installer the shell launches** (Windows; the shell's side, "the shell spawns every installer itself").
On the holder of (a), during its install.
- Pass: `turn-state.json` keeps the turn at `confirmed`, then `installing` with the installer's process id and start
  time (`installers`) BEFORE the installer runs; that process is the per-user installer of Y; the till comes back on
  Y and says `started`, then `verdict: passed`; the hub's turn goes `asked` → `confirmed` (sealed) → `installing` →
  `started` → ended (passed).

**(c) The server's update gate stays held while a till installs** (row 84). On the master, during (a)/(d)'s install.
- Pass: the API's status says `tillTurn.held: true` with `installSince` set while the till installs, and `held:
  false` once the turn ended; the supervisor's gate says it is held for the till while it is.

**(b) A till that sells is not given the turn; a till given the yes refuses new sales until the install.** On Till
B (it carries the device), after Till A passed Y (A had no device, so the order and `printer_unproven` do not hold
B back).
- First: a sale in hand in B's window (the sale page with a line in it). Pass: B's ask is answered `sells` (or its
  second question `receipt_open` / `sells`), no turn is kept for it, and it sells on.
- Then the sale finished and B idle: B gets the yes. Pass: from its yes until it says `started` (or the turn comes
  back) a new sale on B's device is refused at the hub's door (`409 till_updating`) and by the shell's bridge
  (`till_updating`).

**(e) A forced failure, and the way back** (section 3's way back, section 6). Till B installs Y with the marker
file in place: Y panics before its UI on each start.
- Pass: the start guard counts the crash loop and goes back to N by its kept installer (never elevated); B comes
  back on N; its turn ends with `verdict: back` (`backTo` N); the rollout of Y STOPS in this shop; B's printing is
  refused no more; B refuses Y from then on.
- What a 0.1.18 shell cannot show: the verdict `failed` (and so the way back's own second question at `failed`) is
  said only by the check after an update, which is B57's; B56's shell says `passed` at its UI, and `back` after a
  way back by itself. Those rows are recorded NOT RUN, with that reason. The admin's *End this till's turn* is run
  only if a way back that cannot run can be made on a real till (its kept installer removed before the crash), and
  otherwise recorded NOT RUN with what is missing.

## Not run here, and why

- The cloud's turn (a till registered to lgrai.app) is given only at a shell's start, and a cloud till with its window
  open counts as selling: it is not the turn of a shop, and the lanes' rollback cell runs it instead.
- Nothing here touches production: the hub is the lab master, the versions are offered by the lab's global-eph, never
  by lgrai.app's `DESKTOP_RELEASE_VERSION`.

## Cleanup

Every guest of the run destroyed, the global-eph run down, the test images kept (`GE_KEEP_IMAGES=99`), the lab lock
released, Y's draft and its branch deleted.
