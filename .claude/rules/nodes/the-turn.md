---
paths:
  - "packages/services/src/biz/desktop/till-turn*.ts"
  - "packages/services/src/biz/desktop/till-sells.service.ts"
  - "packages/api/src/lib/till-turn.ts"
  - "packages/api/src/lib/till-receipts.ts"
  - "packages/api/src/controllers/desktop-v1.controller.ts"
  - "packages/api/src/controllers/desktop-rollout.controller.ts"
  - "packages/fiscal/src/device-turn.ts"
  - "packages/db/src/models/desktop-rollout.model.ts"
  - "docs/architecture/the-turn-protocol.md"
  - "packages/desktop/src-tauri/src/update.rs"
  - "packages/desktop/src-tauri/src/install.rs"
  - "packages/desktop/src-tauri/src/bridge.rs"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The turn

Part of [`nodes.md`](../nodes.md), the rule of its area: the turn (B56), one till of a shop installs at a time
Every section stands here as it stood there. Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## The turn (B56, #1287)

The protocol a shell aligns to, whole: [`docs/architecture/the-turn-protocol.md`](../../../docs/architecture/the-turn-protocol.md).
⚠ A change of a question, answer, code, word or wait changes that page in the same PR (`PROTOCOL CHANGED in #<n>`).

- ⚠ **The turn is the rollout's record, never a process's memory** (`DesktopRollout`, one per org and version, class
  N, only the org's home writes it): ask and confirm are compare-and-sets on `rev`, so of two tills one wins (row 47).
  A turn taken back after 2 minutes, or a legacy hold run out, is read free by everyone (`turnFree`) and written so
  by the next write: never add a sweep that frees it, and never free one whose `installing` was acknowledged.
- ⚠ **A door that prints calls `assertTillNotUpdating` before it writes** (#1545): it marks the device until the request ends
  (`documentOnItsWay`, `atRequestEnd`), and no yes is given over a mark; a yes in that gap left a paid sale with no receipt.
  Marked BEFORE the look, so one of the two always sees the other. A sale's retry goes through it too (#1553).
- ⚠ **A free turn may still refuse** (#1540, `till-turn-shut.ts`): a sealed yes taken back after 2 minutes frees the turn,
  never the till's devices. Every write that takes a turn off its record merges `leftBy`/`keepShut`; never read `turnFree`
  as "it prints". Of the devices only: `tillRefusedBy` leaves it out by the till's token alone, or a shop that sells
  without a printer is refused for nothing. The till's own ask frees it (`takenBack`: `freeTakenBack`), as `endedOwn` does; `endedTurnOf` never
  names one. ⚠ A first question answered `no` ends the till's own turn at `asked` (`forgetAsked`), or a second question that
  comes late seals a yes nobody keeps. ⚠ A report with no `turn` word frees nothing: a shell from before #1540 can keep its printer shut and say none.
- ⚠ **`deviceTillTook` alone proves nothing** (#1541): read it through `deviceTillTookIt`. A way to end a turn with
  nothing installed goes through `tookAfter`/`tookAfterEnd`; where nobody can say, it counts as installed.
- ⚠ **One turn per org, whatever its version** (mend 2): the turn lives on its version's record, and the unique
  `one_turn_per_org` (`{orgId: -1}`, partial on `turn.name`) lets one record of an org keep one. Every way to take a
  turn (`askTurn`, `legacyManifestTurn`, the cloud's at its start) refuses while another record keeps a turn not
  free (`turnsElsewhere`), and clears a free one there first (`clearFree`): a free turn still holds the index. A clash
  (11000) is a lost compare-and-set (`writeIf`). A new way to take a turn goes through the same two steps.
- ⚠ **Go on without it is the server's to refuse** (`goOnFrom`): 409 `holder_not_silent` unless the holder is silent
  (`holderSilent`: at `installing` 15 minutes from `installingAt`, at `failed` 15 minutes from `failedAt`, at
  `going_back` 15 minutes from `wayBackAt` (the way back's yes, #1434 mend 2), and in these NOT heard from (`holderHeard`: `lastSeenAt` within `HEARD_MS`, 90 s, on the
  version it installs from, `turn.from`, or at `failed` and `going_back` the turn's version); at `started` 15 minutes from
  `startedAt`) or the first till waits; the write is conditioned on the turn's name and step (`turn_changed`). A till
  heard under the NEW version without saying `started` (row 88) stays silent: never count every word as "heard".
- ⚠ **Only the turn passes on**: a holder whose printing was refused is kept in `silentRefused`, refused at the device
  and the doors until it speaks again: `started`, `give_back` or a verdict naming THAT turn (`heardAgain`;
  `installing` is not). ⚠ **An ended turn is not replaced by a new one** (#1434 mend 4, ruling 1): while a till has
  its own entry, its ask (first, after `own_turn`, before the cloud's `no_turn`), its second question and its legacy
  manifest get no turn (`endedTurnOf`: `turn_ended` + the turn's name and version, `BUSY_AGAIN_SEC`), and a word of a
  later turn frees nothing (mend 3's `heardInLaterTurn` is gone: never bring it back). Besides those words,
  only `releaseSilentRefused` clears it: the till revoked, a device moved off it (that device only), or the Desktops
  page's "release its devices" (`POST …/desktops/rollout/tills/:desktopId/release-devices`, audited). Never clear it
  any other way, and never by a sweep or an age: a till switched off mid-install may still hold a receipt's port when
  it comes back. `rolloutsOf` returns every record that keeps one, and the page shows it, whatever its version.
- ⚠ **The yes is kept inside one budget** (mend 3, F1): `confirmTurn` notes the time before the first part and runs
  the parts, their reads and hops and the record's write inside `YES_BUDGET_MS` (7 s, well inside a part's 15 s and the shell's 10 s wait,
  `YES_PART_MS`), each bounded by what is left (`maxTimeMS`, the hop's signal). A write that comes back after it is
  ended on its own confirm's name (`turn.confirmId`), the parts given back, and the answer is `busy`; otherwise a
  second write seals it (`turn.sealed`) and only then is yes said. A confirm that meets a `confirmed` turn, sealed or
  not, ends it and says `busy` (#1427 mend 1): a yes is said once. `installing` is acknowledged from `confirmed` only
  when sealed. Never move the budget's start after the first part, and never answer yes before the seal.
- ⚠ **A part of the yes is its confirm's own** (`device-turn.ts#giveYesPart`): named by the confirm, several per
  device, and given back only by name, so one confirm never gives back another's part while that one still counts on
  it.
- ⚠ **A device with no live presence row is granted its part in the asking process only when no OTHER process's row
  went stale within `STALE_HOLDER_MS`** (twice `DEAD_MS`, 40 s; mend 3, F5): otherwise `busy`. A read or hop that runs
  past its deadline is `busy` too; `receipt_open` is said only when the process that holds the device said no.
- ⚠ **A till's devices are those it is assigned AND those its bridges hold** (`devicesOfTill`): a yes, or "does it sell",
  by `fiscalDeviceIds` alone installs over a receipt on a device just taken off it (`fiscal/devices.md`).
- ⚠ **One deadline for the whole confirm** (#1425; `till-turn-confirm.service.ts`): answered within
  `CONFIRM_ANSWER_MS` (8 s) of the request's arrival, noted by the route before the window's word, inside the shell's
  10 s wait. Every read, hop and write on its path is bounded in the process (`within`, the hop's signal) as well as on
  the server (`maxTimeMS`), the steps before the parts too; a compare-and-set that lost restarts neither the deadline
  nor the yes's budget, which leaves `SEAL_MS` of the deadline to the seal. Past it the answer is `busy` at once, and
  the turn's end and the parts given back run on unawaited (`fire`; a part left behind dies at its 15 s). Once the
  record refuses, the parts are given back unawaited too. Never await a step there without `within`, and never note the
  arrival inside the loop. The arrival is noted by the desktop's guard before the token's check, whose read on this
  route is bounded by the deadline (`maxTimeMS` and `within`; past it 503 `busy`; #1427 mend 1).
- ⚠ **A `busy` names its path, and its wait is `busyWait(path)`** (#1427 mend 1): `retryAfterSec: 0` (at once) only
  where the till's devices may stay refused until it asks again (`deadline` once the turn was read, a late seal
  included; `late_keep`; `kept_yes_met`), else `BUSY_AGAIN_SEC` (10 s: `parts_held`, `device_moved`,
  `ended_meanwhile`, `out_of_tries`, `before_read`), so a shell never loops its notice. A new `busy` takes a path
  there, never a bare `no('busy')`. A `busy` whose `ending()` may not have landed waits 0 whatever its path
  (`busyWait(path, ended)`, #1434 N2). Once the confirm read the turn, a `busy` ends it: on its name at `asked` (the turn last read, a read after a compare-and-set that lost included), or this
  confirm's own yes NOT SEALED (`ours`; at a way back `backToFailed`). ⚠ **An undo never touches a sealed turn**
  (#1434 mend 3, ruling 1, reversing #1427 mend 1): a seal that landed stays, however late its answer (`busy` 0): the
  till's ask ends an install's (`endedOwn`), a way back's second question asked again is answered yes. An end before
  the seal makes the seal match nothing. Left to the till's next ask: a deadline before the record was read, an end
  that does not land, a seal that landed. Every undo filter of the confirm carries `'turn.sealed': false`; never drop it
  (the way back would run unrefused). "Never" is THIS confirm's own undo (mend 4, ruling 3): a confirm that meets an
  install's `confirmed`, sealed or not, ends it by design (`kept_yes_met`, `till-turn-confirm.service.ts`), safe since
  that turn's `installing` then gets `ack: false` and no installer starts.
- ⚠ **A yes the shell did not hear is never trusted** (#1427 mend 1, replacing #1425's same yes): at its ask, the
  till's own turn at `confirmed`, sealed or not, of ANY version, and its own turn of another version at `asked`, are
  ended by name (`endedOwn`, the parts given back by `ctx.takeBack`) and a turn is given afresh through every check:
  a sale taken since the lost yes is seen (row 39). Safe because the installer starts only on `installing`'s `ack:
  true`, which an ended turn never gets. Never answer a re-ask with the old yes, and never `turn_held` with itself as
  the holder: at `installing` and after it is kept, and answered `own_turn` by name (#1434).
- ⚠ **`started` is acted on from `confirmed` only when sealed** (#1425), as `installing` is: an unsealed yes was never
  said, and a word that names it is acknowledged and acted on in nothing. Said again at `started`: `ack: true, acted:
  false` (#1434 mend 3, F5).
- ⚠ **The part of a yes is in the record before any process is asked for its own** (#1425, item 3): `turn.parts`
  (the confirm's name, its devices, `until` = `RECORD_PART_MS`, 15 s, the hub's clock), read by `deviceRefusedBy` and
  `tillRefusedBy`; the keeping write pulls it, the turn's end takes it. A device's process writes its presence row
  before it prints, and the confirm writes the part before it reads that row, so a bridge that comes back on another
  process in the confirm's seconds is either seen there (its process is asked) or refused by the record. Never swap
  either order.
- ⚠ **No turn for the version the till runs** (#1425): `askTurn` answers `runs_version` only when the ask's own
  `runs` (#1427 mend 1) equals the version, never from the row's `appVersion`, which lags the shell (a way back not
  reported yet) and would refuse that version for good; an ask without `runs` never gets it. `from` is `runs` too.
- ⚠ **No device is moved onto a till in its turn** (#1425, item 5): `updateDesktop` refuses (409 `till_updating`, our
  own words) before anything is written while the till holds a live turn that is not a legacy hold nor at `failed`
  (`liveTurnOf`; #1434 mend 3, F4: nothing is refused at `failed`, and the way back's yes reads the devices again), and
  after its write looks again: a yes kept meanwhile, past `asked`, takes the device off again and refuses. The confirm
  reads the till's devices again after its keeping write and answers `busy` for one it did not cover. Of the move and
  the yes, the later reader sees the other's write. A device moved OFF a till in its turn stays refused until the turn
  ends.
- ⚠ **#1434.** An own turn at `installing` or later is answered `own_turn` by name (`ownTurn`), FIRST, on the cloud
  too, before `no_turn` (mend 2); an own legacy hold ends only at an ask whose `runs` IS its version. The hub trusts `give_back`/`verdict: back`: the page's section 6
  lets a shell say one only once no installer of that turn can run. An own unheard yes ends BEFORE any check. A device
  is this process's only by its LIVE row (`holderElsewhere`), never `isDeviceConnected`. `boundedStepFailed` (a bound,
  the network, a step-down) is `busy`. `undoUpdate` undoes only what holds the request's values. `REFUSAL_READ_MS` 10 s.
- A part's life in its own process runs on `performance.now()` (#1425, item 7), never the wall clock; the record's
  `until` is the hub's wall clock, read by every process.
- ⚠ **A way back counts as an install** (mend 3, F4): at `failed` the gate's 15 minutes (`tillTurnForGate`) and the
  holder's silence run from `failedAt`, at `going_back` from `wayBackAt` (its yes), never from the install it goes back
  from.
- ⚠ **A way back asks its own second question** (#1434 mend 2, ruling 1): the verdict `failed` keeps the turn at
  `failed` and refuses NOTHING (`turn.refusing: false`; the gate stays held). When the till is free its shell asks
  `confirmTurn` naming the turn: the same checks as an install's but the rollout's stop; the yes keeps `going_back`
  (`wayBackAt`, `refusing`, `confirmId`, sealed as an install's) and only that sealed yes refuses its printing. A `no`
  there ends nothing (`backToFailed`: back to `failed`, this confirm's part pulled). A sealed `going_back` asked again
  is answered yes (a late copy must not lift the refusal under a running way back), and moves `wayBackAt` (the gate's
  clock, the silence) and `lastWordAt` (End's 15 minutes, mend 5) forward to it with `$max`, never back, nothing
  else (mend 4, ruling 2); an unsealed one
  goes back to `failed` (`busy`, 0), only while still unsealed (mend 3). Never refuse from the verdict, and never end
  the turn on a way back's `no`.
- ⚠ **Known limit (#1434 mend 3, ruling 8): a till can sit at `failed` while it sells**, for as long as its way back's
  question is refused (each `no`): the rollout stays stopped, no other till takes a turn, the gate stays held. A till
  that sells is heard, so *Go on without it* never opens; only its shell's `started` under another version or
  `verdict: back`, or the admin's *End this till's turn*, frees it.
- ⚠ **The record is class N** (mend 3, F6): after an org moves home, its `stopped` rollouts and `silentRefused`
  entries stay on the home it left, and the new home starts with none: a rollout stopped there is open on the new
  home, and a till refused there prints. A known limit, not a bug to work around with a replicated copy.
- ⚠ **A shell from before the turn has begun nothing at `asked`**: the gate's `installSince` is null for its whole
  hold (20 minutes from its last manifest), and its report of the version times it (`noteReportedVersion`). ⚠ That report
  ends nothing, `seq` or not (FR-20.128): the hold ends by the version's own check, or as passed after `LEGACY_PASS_MS`.
  Once a report said `updateTrial` (`turn.checking`) it never passes by time: after `LEGACY_TRIAL_MS` it HOLDS (`silentCheck`).
- ⚠ **The check after an update** (FR-20.128, `till-turn-check.service.ts`): `updateCheck` and `updateTrial` stay `t.Unknown()`:
  no value of them refuses a report. Acknowledged only once stored, never off an `older` report. `verdict` gets no new
  value: hubs in the field would refuse the whole report.
- ⚠ **A rollout can hold without being stopped** (`till-turn-stop.ts#isHeld`): a new way to take a version reads it beside
  `isStopped`; read `checksOf`, never `checks`. Lifted by that till's check or *Go on without it* (`goneOn`), never by an age.
- ⚠ **A wordless report ends a turn at `going_back` alone** (`till-turn-went-back.service.ts`), made after its yes; with `seq`, 2 minutes on.
- ⚠ **A till at `printer_owed` is never put in `passed`** (`owesPrinter`): its device's proof would count for the next till.
- ⚠ **Every word of the holder is matched by the turn's name, and its version** (`takeTurnWord`): a word of an
  earlier turn, or of a version the turn has left, is acknowledged and acted on in nothing (row 90), but a verdict,
  which is kept under the version it names. `installing` is acknowledged (`ack: true`) only to the holder of the turn
  it names, while that turn is not taken back: the shell starts its installer on nothing else.
- ⚠ From that yes until `started`, or until the turn comes back, nothing prints on the till's devices: at the device's
  turn, and sooner at the doors of a sale, a storno, a counter receipt and a counter refund, before anything is written,
  by the device and by the till's token (`till_updating`, 409). From the way back's sealed yes (`going_back`) until
  `started` under the version gone back to too; never at `failed` (#1434 mend 2, replacing mend 1's F6).
- ⚠ A turn is taken back after 2 minutes without a word, only while `installing` is not acknowledged; `installing` is
  acknowledged only to the holder, and written only while `turn.lastWordAt` is within the 2 minutes by a clock read
  for that write (mend 2, N1). A word of an earlier turn or of a version the turn has left is acknowledged and acted
  on in nothing; a verdict of one is kept under its version (row 90).
- ⚠ `sells`, `server_on_trial` and `receipt_open` at an install's second question END the turn: the till asks again
  from the first question. The confirm is never repeated after a no. At a way back's (`failed`) they end nothing.
- ⚠ A verdict `back` (the shell already went back, a crash loop's way back included) is acted on from `installing`,
  `started`, `failed` and `going_back`: kept, the rollout stopped, the turn ENDED. `failed` (only from `started`) keeps
  the turn at `failed`, then `going_back`, until `started` under the version gone back to (at either step).
- ⚠ **A reported crash loop of the version offered stops its rollout** (#1488, `till-turn-crash.service.ts`): the
  `updateRecovery` report (`crash_loop`, `rolled_back`), never only a word of the turn, which a version that dies at its
  start never says. In `PUT /self` it is taken BEFORE `noteReportedVersion`, which would pass a legacy holder by the very
  report that says it crash-loops, and `received` is answered only once the record has it. It never ends a turn (but a
  legacy hold) nor lifts a refusal: it does not say that no installer runs. One crash loop stops a rollout once
  (`crashes`, `till-turn-crashes.ts`): on an OPEN rollout only the same till's same `at` is known, everything else is news
  and stops (a `back` and a report are one event only while their stop stands): where two events cannot be told apart,
  stop. A new way for a till to say a crash loop goes through that list. Another version's stops nothing.
- ⚠ **A till's failure writes a stop only through `stopFor`**: a stop that stands keeps who, when and why. An admin's
  *Stop* too (`state: 'open'` in its filter, #1494), and *Release again* wins only on the `rev` the page read: a new word
  of the page that clears what a till did sends the `rev` too. The page's card with no record (#1506) writes nothing.
  A yes given before the stop gets no `ack: true` to its `installing` (#1507); one acknowledged before it always does.
- ⚠ **A stop holds on the cloud too** (#1501, `till-turn-stop.ts#readStop`): `no_turn` and the cloud's manifest without
  `turn=1` both let a till install, so each reads the org's record first (`stopped`, 204). A new way for the cloud to hand
  out a version reads it too. It says `elsewhere` while the org is not written there: no leave to install (#1287). Unread is `busy` or 503, never the version. An ask with `runs` = `version` stays `no_turn`:
  0.1.18 learns by it that its turn is gone (`learn_turn`), and knows no `stopped` there.
- ⚠ **`desktop:update` says who asked** (`by`, the row's `updateRequestedBy`): `admin` (*Update now*/*Update all*,
  installs even where automatic updates are off) or `turn` (the turn is free). A turn's notice never overwrites an
  admin's request still being delivered (`markUpdateRequested`); a new sender says `by`, and absent reads `admin`.
- ⚠ **`GET /api/desktop/v1/update` writes** (it gives a shell from before the turn the turn, row 71): listed in
  `route-class.ts#GET_WRITERS`. A shell of the turn says `turn=1` there, and is served as always.
- ⚠ **The gate's `tillTurn`**: absent or null is "cannot say", and the gate stays shut, as busy
  (`updates.rs#till_turn_from`). An API and its supervisor ship together, so a supervisor of B56 under an API
  without it is shut until the API is too. The night's restart asks it too, and a gate's read of the tills goes by
  `hubScope`, never `homeScope`: that hides an org freezing for a move, whose till still installs (#1287).
- ⚠ **"End this till's turn" is an Administrator's only** (#1434 mend 2, ruling 2; `till-turn-page.service.ts#endTillTurn`,
  `POST …/desktops/rollout/tills/:desktopId/end-turn`, `grantOf(user).all`, a reason, audited): only once the turn has
  had no word for `END_TURN_AFTER_MS` (15 minutes, `turnEndable`, heard from or not), written on the turn read (name,
  step, `lastWordAt`). The turn passes on, but a till whose printing it refused STAYS refused (`silentRefused`, mend 3,
  ruling 2), as after *Go on without it*, until it speaks of that turn or the admin releases its devices after a look
  at the till, and gets no new turn meanwhile (`turn_ended`, mend 4). Never lift that refusal there, never offer it
  earlier, to another role, or without the dialog that says so: the shell that cannot know whether its installer runs
  says nothing.
- ⚠ **A printer answered under a version is proven two ways** (#1476, `printerProof.by`): the shell's verdict `passed`
  with `printerAnswered: true` (`shell`, B57's check; the stronger, written in the place of the other) or a command the
  till's own device ANSWERED, healthy, through that till's own bridge (`device_status`,
  `till-turn-proof.service.ts#provePrinterByDevice`). The device's proof counts only for a device assigned to that till
  (`fiscalDeviceIds`), on the record of the version its row runs (`appVersion`), once the till said it runs it (its
  turn at `started`, or it is in `passed`), and while no printer is proven there yet. No answer is kept to be read
  later, so one from before the version, while it installs or through another till's bridge proves nothing. Never set
  `printerAnswered` from the bridge's registration, its presence row or the device row's `status` /
  `lastCommunicationAt` (a registration writes both without the device answering), and never write a `device_status`
  proof over a `shell` one.
  - ⚠ **A device's proof goes with a till that goes back** (#1476 mend 1, `dropDeviceProof`). It is written at
    `started`, before the verdict, so a till that then says `back` or `failed` (or `started` under the version it went
    back to) leaves it behind: before the mend, *Release again* gave the next device till `yes` on a failed till's
    answer. `takeTurnWord` drops a `device_status` proof FROM that till unless it is in `passed`, in its own write after
    the word's (a proof that landed after the word's read made its compare-and-set lose: mend 3's proof moves `rev`), and
    `releaseAgain` drops every `device_status` proof whose till is not in `passed` first. Never drop a `shell` proof,
    and never let a new way to end a turn as failed or gone back skip the drop.
  - ⚠ **A proof counts only from a till that passed; the drops are hygiene** (#1476 mend 2, `printerProven`). Every
    reader of `printerAnswered` reads it through `till-turn.service.ts#printerProven(record, now)`: a `device_status`
    proof counts only while its till is in the version's `passed` (or holds a legacy turn at `started` run out, a pass
    the next write keeps, `passOfFreed`). Why: the drops cover only the words taken on a turn the till still holds,
    and a turn ended another way left the proof (*Go on without it* or *End this till's turn* at `started`, then the
    till's `back` or `started` on its old turn hit the earlier-turn return, so the next device till got `yes`). The
    readers today: `askTurn`'s `printer_unproven` and `provePrinterByDevice`'s "already proven" (a proof that counts
    for nobody gives way to a till that passed). Never read `r.printerAnswered` raw, in a query or in code, for a
    till's turn. `takeTurnWord`'s earlier-turn path drops one too (`back`, `failed`, `started` under another version,
    where the till holds no turn and did not pass), as hygiene.
  - ⚠ **The stored `printerAnswered` never says more than counts** (#1476 mend 3, `passProof`). An API from before
    #1476 (a pod of a rolling deploy, prod runs 2; an image rolled back) reads it raw, so a `device_status` proof sets it
    only when it counts at its write (`provePrinterByDevice`: its till in `passed`, or a legacy turn run out whose pass
    the same compare-and-set writes); at `started` it is stored with `printerAnswered: false`. EVERY write that puts a
    till in `passed` sets the flag from that till's stored proof in the same write: the verdict `passed`, `passOfFreed`
    (`proofOfFreed`: `clearFree`, `askTurn`, `legacyManifestTurn`), `ownTurn`'s legacy pass, `noteReportedVersion`. A
    new way to pass a till goes through `passProof`, or the flag lags (safe, but an old pod holds). The proof's write is
    a compare-and-set on `rev` and moves it, so a pass that read the record before it loses and reads again. The hub
    still decides by `printerProven`, never the flag.
  - ⚠ **A waiting till keeps its LATEST answer** (#1476 mend 3, `keepWaiting`): its reason and its time are updated, so
    a till that first waited `turn_held` and then `printer_unproven` is told when the proof lands (`provePrinterByDevice`
    tells only `printer_unproven` waiters). Before, it stayed `turn_held` and waited its 60 s.
- ⚠ **The hub asks an updated till's device its status itself** (#1526, `websocket/till-printer-ask.ts`), set going by the
  bridge's registration in the process that holds it, never by the shell's word (it may reach another process). Only
  `getStatus`, only with the device's turn free and no fiscal command in flight, and after the first 2 minutes only
  while a till waits `printer_unproven`: each command keeps that till in use for 10 minutes in its shell
  (`BUSY_WINDOW_SECS`), so asking for nobody would put off its next update.
- `till-turn.service.ts` stays under 1 000 lines: the Desktops page's actions are `till-turn-page.service.ts` (mend 2),
  the printer's proof by the device (`provePrinterByDevice`, `healthyAnswer`) `till-turn-proof.service.ts` (#1476 mend 3).

## The turn, the shell's side (B56, #1287; #1418)

Built to the page, section by section (`packages/desktop/src-tauri`): the state machine is `update.rs` (`take_turn`,
`take_way_back`, `HeldTurn::next`, `TurnState`), its glue and the process looks `install.rs` (`TillHere`, `HubHere`,
`procs`), the refusal `bridge.rs`, the reporter and the start `main.rs`.

- ⚠ **`window-state.json` is written only once the UI is up, and never while an installer or a restart ends the shell**
  (#1526, `main.rs#keep_window`, `reopen.rs`): a start under another version than the one kept is the start an update
  made. A new way out that a person takes keeps "closed", after `prepare_exit` (`quit`); a new way back before
  the UI calls `hand_back`.
- ⚠ **No turn is asked while one is kept** (`TurnState::held`, `turn-state.json`), ended or not: `take_turn`,
  `install::install` and `request_step`'s `turn_kept` all wait. A kept turn's word comes first; once its last word is
  acknowledged it is dropped and the till asks again (`heard_word` → `check_now(Turn)`). Never ask "to see whether
  it ended": every row's word is the same ended or not, and a yes would be a second turn. The one exception is a way
  back that cannot run (below), which asks with the version it runs, so never a yes.
- ⚠ **The ask carries `runs`** (`Question::ask`). `own_turn` is kept as told (`HeldTurn::own_turn`, `told`), and
  `turn_ended` with nothing kept as `HeldStep::Unknown` (`hub_ended`, `told`). `runs_version` is a final error.
- ⚠ **The shell refuses nothing while the second question is asked** (#1540): a receipt is a dozen commands, and a refusal
  between two of them books a sale with half a receipt. The hub's own yes stops new documents; the hold begins at
  `hold_when_idle`, after the yes is kept. `hold_now` is only the start's. ⚠ **The turn is on disk at `asked` before that
  question is sent** (`keep_turn(asked)`; not on disk: not asked), so a yes never heard is given back after a restart;
  `forget_asked` drops it at an answer. No answer, any other HTTP answer, a yes of another name, or `busy` 0: the FIRST
  question is asked again at once, then every 10 s until it has an answer (`TurnTill::pause`). ⚠ After a yes in that go, a
  404 to the first question is no answer, never `no_turn` (#1418 mend 1). Every other `no` ends the turn (never confirmed
  again).
- ⚠ **A question's `seq` is taken as it is sent** (`HubHere::numbered`, #1540): the hub ignores an ask older than the yes it
  keeps (`olderThanYes`), a copy that came late. Only for that yes's 2 minutes, or a counter begun again shuts a till out.
- ⚠ **`YES_OPEN_SECS` counts from the question SENT** (`opens_at`: the uptime stamped on the kept `asked`), and the printer
  opens before the word is written to disk (`decide_and_open`, inside `change_turn`'s closure): an old hub sells at 120 s.
- ⚠ **The yes is kept at `confirmed` before `installing`, and `installing`'s acknowledgement at `installing` before the
  installer** (`TillHere::keep_turn`, `acknowledged`). `installing` is said ONCE, in `install_under`, by the shell that
  heard the yes: never from `HeldTurn::next`, never after a restart or for a told turn. A turn that is not installed
  after its yes stays at `confirmed`, whose word is `give_back`; a `confirmed` with an installer's file or process kept
  on it is read as `installing` (its word waits for the look).
- ⚠ **Fail closed on the disk** (#1418 mend 1): `change_turn_at` says whether the state is on disk (temporary file,
  `sync_all`, rename, read back), and `keep_turn`, `acknowledged`, `going_back` and `keep_installer_path` return it.
  Nothing is installed or spawned on a step that is not on disk: a `confirmed` not kept is a yes not heard (the first
  question again, still refusing), an `installing` not kept starts nothing. Never act on a step you could not save.
- ⚠ **The turn's reporter decides no word while the turn is in hand** (`update::TURN_IN_HAND`, `InHand`): a kept
  `confirmed` would otherwise be given back between its yes and `installing`. Process-local on purpose.
- ⚠ **Section 6's table is `HeldTurn::next`, one rule for a start and for `own_turn`**; a word, once decided, is
  kept on the turn (`word`) and said every 15 s until that very word is acknowledged. `acted` is never read: a word of
  an ended turn is answered `acted: false`, and that answer frees the till. `started` of the turn's version from
  `confirmed`/`installing` moves it to `started` (its verdict at the UI follows); every other acknowledged word ends
  it. ⚠ No age ends a word (#1540): one dropped after a weekend off left the hub refusing the till for good.
- ⚠ **Two reports carry the word, so its acknowledgement can come twice** (#1471): the turn's report and the self
  report at the presence socket's start. An answer that acknowledges a word the turn no longer says (moved on, another
  turn, or nothing kept) is `Heard::Already`: logged at info, and nothing done (no hold released, no `check_now`).
  `Heard::Not` is only an answer that does not acknowledge the word. Never match it against the kept word alone.
- ⚠ **A word that ends a turn waits until the shell KNOWS no installer of it runs or can still start**
  (`no_installer_runs`): a boot since the turn's last stamp (a told turn's too, on every OS, and when a process cannot
  be read); a kept process by id AND start time, and the processes it started (created after it, and before a process
  that now holds its id: `procs::started_by`); before an id was kept, no process from the installer's file nor
  `uninstall.exe`; a told turn by its installers' names (`installer_suffixes`: its version's, at `failed`/`going_back`
  its way back's `last-good_<X>…` too; at `unknown`, or `failed`/`going_back` told without `backTo`, ANY kept
  installer, `last-good_*` and `candidate_*`: #1418 mend 2). Anything it cannot read is "not known": nothing said,
  still refusing. Never drop that look to free a till sooner: the hub frees its devices on the word. ⚠ Every path that
  spawns an installer of a turn stamps it first (`install::keep_installer_path`), or a boot before that spawn would
  pass for one after it.
- ⚠ **A boot since is read by the UPTIME, never the wall clock** (#1418 mend 2): each stamp keeps `uptime`
  (`procs::uptime`: Windows `GetTickCount64`, Linux `/proc/uptime`, macOS `CLOCK_MONOTONIC`; all since boot, sleep
  included), and a boot since is an uptime now BELOW the kept one (`booted_since`). No wall-clock rule beside it:
  `now − uptime`, `btime` and `kern.boottime` move with a clock step, which then passed for a boot. A boot whose uptime
  has grown past the kept one is missed: the safe side, the other looks decide.
- ⚠ **The shell spawns every installer itself** (`install::spawn_installer`: the file kept on the turn before, the
  process id and start time right after). Windows: the verified candidate file, held open sharing reads only from its
  proof to its spawn (`pin_installer`), with `nsis_args` (`/P /UPDATE /R /ARGS <the shell's arguments>`, raw, escaped
  as the plugin did), then the shell exits; never the plugin's `Update::install`, whose launcher gives no process id.
  Its id not kept after the spawn is logged once (`installer_not_kept`), nothing more: it runs already, and the file
  kept before finds it (the path rule). macOS: the plugin replaces the app in this process, so the installer's identity
  is this process's, kept first with the turn stamped (`keep_installer`, its uptime), and ⚠ not on disk = NO install
  (fail closed, #1418 mend 2). The crash loop's way back (`main.rs#start_guard_inner`) keeps its installer on the kept
  turn the same way.
- ⚠ **The shell's own refusal is restored at the start from a kept `installing`, `going_back` (or an ended turn that
  refused), before a bridge opens** (`setup`, `hold_now`), never from `failed`, nor from a `confirmed` no installer
  reached (its word is decided there). ⚠ **It ends when the word is DECIDED, before it is said** (#1540,
  `HeldTurn::refuses`, `main.rs#decide_turn`), never at the acknowledgement: a lost answer left the hub selling on a shut
  printer. With no install begun it ends by itself at `YES_OPEN_SECS` (`BridgeState::open_at`, by the uptime, read at each
  command), and `install_begins` then refuses the install: never start an installer without it.
- ⚠ **What the shell says on a fiscal bridge beside its messages is a field of the ping** (#1540, `giveBack`), and only
  once registered: an older hub answers an unknown message with an error, and closes a socket that speaks before that.
- ⚠ **The way back** (`take_way_back`, `main.rs#way_back_tick`): at `failed` when the till is free, after the notice;
  at `going_back` once no earlier installer of it runs, again without the notice. *Not now* sets `way_back_after`.
  Its yes is kept at `going_back` before it goes; a command in flight puts it off, never gives it back. `turn_ended`
  or `stale`: never gone back under it.
- ⚠ **A way back that cannot run NEVER asks its second question** (#1418 mend 2): each yes, said again, moves the
  hub's `lastWordAt`, and End counts its 15 minutes from it (`turn_not_quiet`), so a till asking every tick was refused
  for good. Cannot run: its kept installer cannot be made (row 44: at `failed` before any yes, no notice either), or
  its yes was had and then did not start (`Failed`) or was not kept (`NotKept`, `way_back_after` set too): the turn is
  stuck (`way_back_stuck`, on disk AND in the process). It learns its state from the FIRST question (`learn_turn`,
  every `LEARN_SECS` = 60 s), asked with `version` = `runs` (never a yes, and it moves nothing): `own_turn` naming it =
  still held, say nothing; `turn_ended` naming it, or `runs_version`/`not_offered` (answered past the hub's own and
  ended checks) = `hub_ended`, its word once no installer runs, the refusal lifted on its acknowledgement; anything
  else = not known. Never send a repeated yes to learn a state. Logged once per turn.
- ⚠ **`desktop:update` carries `by`** (`UpdateBy::of_message`; none or unknown is `admin`): `admin` installs with
  automatic updates off too (`on_check` → `Origin::Button`); `turn` only wakes a promise that waits.
- ⚠ **`seq` lives in `turn-state.json`**, taken before every report, the start guard's too: never reset it (row 93).
  The manifest is asked with `turn=1` (row 71).
- ⚠ **B57 (`check.rs`; why: `docs/history/nodes.md`): on trial until the check's verdict, never until `shell_ready`.** Only
  `Proven` calls `mark_started`, `Kept::settle`, `TurnState::proven`. "On trial" is `UpdateState::on_trial`, never `attempting`.
  `failed` is only for what worked under X (`Snapshot`): a new way to fail goes through `Watch::fails`. `updateCheck` waits for
  its turn's `started`; to a hub that acknowledges none, never `passed` for `held`. `update-check.json` is its own file.
- ⚠ `shell_ready` keeps a candidate of a newer version fetched and waiting for its turn (fetch once and keep), and
  settles the kept installers only otherwise (`main.rs`, before `rollback::Kept::settle`, which is not B56's file).
- ⚠ **A command that blocks runs in `spawn_blocking`; never `block_on` on a tokio worker** (#1470): an `async fn`
  command's body, and a plain `fn` marked `#[tauri::command(async)]`, run inside the task Tauri spawns on its runtime,
  where `tauri::async_runtime::block_on` panics ("Cannot start a runtime from within a runtime"). `install_update`
  runs its body through `main.rs#off_the_runtime`, as `open_lgr` and `enroll_desktop` do, and `install.rs` waits for
  the updater plugin only through `install::wait_for`. A command that only needs the main thread free is still
  `spawn_blocking`, never `(async)` alone (`main.rs#every_async_command_runs_its_body_off_the_runtime` pins it). A panic
  in such a body is logged at ERROR with the command's name and answered `shell_fault: <command>`, which the Overview
  says in words (`shell.overview.updateFault`), never the runtime's "task N panicked".
- ⚠ **`installing` is held by a guard** (`update.rs#Pending::while_installing`, `Installing`): cleared on every way
  out of the install, a panic's unwinding included, or every later press answers `install_in_progress` until the
  shell restarts.
- ⚠ **A panic inside the install is a failed attempt** (`update.rs#attempt_settled`, `INSTALL_PANICKED`): caught
  around `attempt` in `try_install` and answered `install_panicked: <message>`, through `Pending::failed` like any
  failure (counted, backed off, withdrawn after `MAX_REQUEST_FAILURES`) and with `handed_over` cleared, so the next
  start counts no `install_did_not_take`. Not a final error.
- ⚠ **A panic in a tick of the update loop never ends it** (#1470, `main.rs#tick_loop`): each tick (the hub's
  request, the way back, the promise, the check and its install) runs under `catch_unwind`, the panic is logged as an
  error with the step it was at, and the next tick runs. Ended, the loop's thread took automatic updates, the kept
  promises and the way back with it until the shell restarted.

