# The turn's protocol: what a till's shell says to its hub, and what it does on each answer

**Status:** built, the hub's side (FR-20 B56, #1287: #1416, #1427, #1434). **This page is the protocol**: the one
text the shell (`packages/desktop/src-tauri`, #1418) aligns to. The design it serves is
[Updates without a gap](updates-without-a-gap.md), "When a till installs" and "One till at a time", and its rows of
"What can go wrong" (39, 41, 42, 67, 71, 78, 84, 88, 89, 90). A change of the protocol changes this page in the same pull
request, whose body ends with `PROTOCOL CHANGED in #<n>: …` naming what changed here.

The hub's code: `packages/services/src/biz/desktop/till-turn.service.ts` (the first question, the words, the page's
actions), `till-turn-confirm.service.ts` (the second question), `packages/api/src/controllers/desktop-v1.controller.ts`
(the routes), `packages/api/src/lib/till-turn.ts` (the refusal and the parts of a yes).

## What the turn is

The tills of a shop install a version one at a time, and never on a till that sells. One till of a shop (an org) holds
**the turn**, whatever its version. From the hub's yes at the second question until the till says `started`, and from
its verdict `failed` until it says `started` under the version it went back to (a way back counts as an install), or
until the turn comes back, nothing prints on that till's fiscal devices: the hub refuses it, and the shell refuses it
too (section 4).

Every request below is the desktop's own: `Authorization: Bearer <desktop token>`, as for every `/api/desktop/v1/*`.
Times are ISO strings, and every answer of `POST /turn` carries `serverTime`.

**Names.** `turn` is an opaque string of at most 64 characters (a UUID today), the hub's own; never a moment of the
till's clock. `version` is the semver string of the manifest, at most 40 characters. Every word of the holder names its
turn, and every word but `give_back` its version too.

## 1. The manifest

`GET /api/desktop/v1/update?platform=…&current=…&turn=1`. A shell of the turn sends `turn=1`, is served the manifest
as before, and asks for the turn before it installs. Without `turn=1` the hub treats it as a shell from before the turn
(section 8).

## 2. The first question: ask

`POST /api/desktop/v1/turn`

```json
{ "step": "ask", "version": "1.2.3", "runs": "1.2.2", "wayBack": true, "atStart": false, "startInstall": false,
  "window": { "open": false, "since": "…" } }
```

| Field | Meaning |
|---|---|
| `version` | The version fetched and verified; it must be the one offered. |
| `runs` | The version the shell runs now. Send it on every ask (#1427). |
| `wayBack` | The version before is kept on disk (the first till of a version needs it). |
| `atStart` | Asked at the shell's start, before its window opens. |
| `startInstall` | On the cloud: it can install only at its start. |
| `window` | Optional: the till's window, as on the report. |

The answers:

| Answer | What the shell does |
|---|---|
| `{ "answer": "yes", "turn", "version" }` | It holds the turn at `asked`. It has 2 minutes to say its next word (the second question, or `installing` at its start), or the turn is taken back. A first question asked again while its turn is at `asked` (same version) gets the same name. |
| `{ "answer": "no", "reason", "retryAfterSec", "holder"?, "why"? }` | Ask again after `retryAfterSec`, or at once on `desktop:update` with `by: "turn"` (section 7). The codes are in section 9. |
| `{ "answer": "no", "reason": "own_turn", "turn", "version", "step", "legacy"?, "backTo"?, "retryAfterSec": 0 }` | Its OWN turn is past its yes (#1434): say the word that ends it, naming that `turn`, by the rule of section 6 (which may be to say nothing yet), then ask again once it is acknowledged. |
| `{ "answer": "no_turn" }` | The cloud, asked not at its start: install under the rules as built, as under a hub from before the turn. |

The checks of an ask, in the hub's order (the first that answers ends the ask):

1. **On the cloud, an ask not at the shell's start** is answered `no_turn` (`cloud_at_start` when it says
   `startInstall`), before anything else is read. The cloud gives a turn only at a shell's start.
2. **Its own turn at `installing`, `started` or `going_back`, of any version**, is answered `own_turn` by its name, its
   version and its step, and at `going_back` the version it goes back to (`backTo`, when its verdict said one). It is
   never answered `turn_held` with itself as the holder. Nothing changes on the hub: its printing stays refused while
   the turn refuses it, until its word (section 6).
3. **Its own legacy hold** (a shell from before the turn on this till was given the turn by its manifest request): with
   `runs` equal to the hold's version, the hold ends as passed (that install is done) and the ask goes on; otherwise
   (no `runs`, or another version: that install may still run) it is answered `own_turn` with `legacy: true`, and a
   `give_back` naming it ends it (section 6).
4. **Its own turn at `confirmed`, sealed or not, of any version, and its own turn of another version at `asked`** are
   ended by their name (a yes the shell did not hear is never trusted, #1427), and the ask goes on through every check
   below, a turn given afresh under a NEW name. This comes before the checks of the version (#1434 mend 1): nothing
   was installed under that yes, so an answer that gives no turn (`not_offered`, `runs_version`, `stopped`, `passed`)
   never leaves the till's printing refused for the 2 minutes until it would be taken back.
5. `not_offered`: `version` is not the version offered.
6. `runs_version`: `runs` equal to `version`, and no record is made. Do not ask again for that version. An ask without
   `runs` never gets it.
7. On the version's record: `stopped`; `passed`; its own turn at `asked` of this version (the same yes, above); another
   till's turn, of this version or another, `turn_held`; the order (`first_till`, `below_min_first`); `way_back_needed`;
   `printer_unproven`; `server_on_trial`; `sells`. Then the yes. A record that changed under every try: `busy` (10).

## 3. The second question: confirm

Ask it after the notice to the person (10 seconds, with *Not now*), when the till is about to install.

```json
{ "step": "confirm", "version": "1.2.3", "turn": "<turn name>" }
```

**The shell waits 10 seconds for its answer.** The hub answers within 8 seconds of the request's arrival
(`CONFIRM_ANSWER_MS`, noted before the token's check).

| Answer | Meaning, and what the shell does |
|---|---|
| `{ "answer": "yes", "turn", "version" }` | From now on the till's devices refuse to print (`409 till_updating` at the doors, a refused device turn). **Keep the turn's name and version on disk now, before `installing`, across a restart** (#1434). Then say `installing` (section 4). |
| `no` + `stale` | Not this till's turn (or not of that version). |
| `no` + `taken_back` | More than 2 minutes passed without a word. |
| `no` + `stopped` | The rollout of that version is stopped in this shop. |
| `no` + `sells` (+`why`) | A sale or a storno is in hand on this till. |
| `no` + `server_on_trial` | The shop's server is under its own watch, or cannot say. |
| `no` + `receipt_open` | The process that holds one of its devices said a receipt is open there. |
| `no` + `busy` (+`retryAfterSec` 0 or 10) | The hub could not keep the yes in time, a device's holder could not be said in time or held it until just now, a device was moved onto the till, or a yes already kept was met (a confirm repeated or racing). |
| HTTP 503 `{ "code": "busy" }` | The token's check could not be made in time (before any step of the turn). |

- **Every `no` ends the turn** (`stale`: it was not this till's). Nothing is refused on the till's devices because of
  it, nothing is installed, and no `give_back` is needed. **Never confirm again**: ask again from the first question.
- **After `busy`, ask again after `retryAfterSec`**: `0` means at once, because the till's devices may stay refused
  until it does (its ask ends its own turn); `10` otherwise. After any other `no`, after `retryAfterSec` (60), or at
  once on `desktop:update`.
- **No answer within the 10 seconds, or the request failed on its way:** the yes, if there was one, was not heard,
  and is never trusted. Ask again from the first question at once. The hub ends the till's own `confirmed` turn at
  that ask and gives a turn afresh under a new name. Never install under the old name: its `installing` is `ack: false`.

**Any other HTTP answer, to either question, is no answer** (#1434 mend 1): a status that is not 200, the 503
`{ "code": "busy" }` of the token's check (it could not be made in time, before any step of the turn) among them, or a
body that cannot be read. Only the desktop's own credential answers (`desktop_revoked`, `key_rotated`, as on every
route) are handled as on every route. After no answer to the **second** question: ask again from the first question at
once, as above. After no answer to the **first** question: ask again from the first question after 10 seconds (a yes
that was lost is answered again with the same turn while it is at `asked`). Never confirm a turn whose first question
got no answer.

## 4. The holder's words

They go on the report, `PUT /api/desktop/v1/self`, field `turn`:

```json
{ "turn": { "step": "installing", "turn": "<turn name>", "version": "1.2.3" } }
```

| `step` | Fields | Said when |
|---|---|---|
| `installing` | `turn`, `version` | After the yes, before the installer. |
| `started` | `turn`, `version` (the version it runs), `backTo`? | By the new version at its start; or, after a verdict `failed`, by the version it went back to. |
| `verdict` | `turn`, `version`, `verdict` (`passed` \| `failed` \| `back`), `reason`? (≤ 64), `printerAnswered`?, `backTo`? | After its check under the new version; `back` once it has gone back by itself. |
| `give_back` | `turn` | It will not install now (it installed nothing). |

The answer's `turn` field: `{ "step", "turn", "ack": true|false, "acted": true|false }`.

- **`installing` is acknowledged (`ack: true`) only to the holder of the turn it names**, at `confirmed` with its yes
  sealed (or at `asked` at its start), while that turn is not taken back. **Start the installer only on `ack: true`,
  and keep on disk that `installing` was acknowledged before it starts** (section 6 reads it). With `ack: false`, or no
  acknowledgement within 50 seconds, install nothing, carry commands again, give the turn back and ask again.
- **`installing` is said once per turn, by the shell that heard its yes, in that run** (#1434 mend 1). Never for a turn
  the shell was told by `own_turn`, and never after a restart: section 6 says the word for those. Said again at
  `installing` (its answer lost on the way) it is answered `ack: true, acted: false`, and nothing is renewed: the time
  of the install, from which the gate and the silence count, stays.
- **Every case of `ack: false`**, all with `acted: false`:
  - `installing` that names no turn the hub keeps, another till's turn, or a legacy hold;
  - `installing` of a version the turn does not have, or of a turn taken back (2 minutes without a word, read by the
    clock of the write);
  - `installing` while the turn is at `confirmed` not sealed, at `asked` not asked at its start, or at `started` or
    `going_back`;
  - any word, `installing` or another, when the record changed under every try (4), or on a server that is not the
    org's home (`home_elsewhere`): say it again on the next report.
  A report answered without a `turn` field (a 503 `report_not_kept`, or any answer but 200) did not acknowledge its
  word either.
- Every other word is acknowledged. `acted: false` means it was of an earlier turn, or of a version the turn has left,
  or of a step it does not act on (below), and nothing was done with it (row 90). A verdict of an earlier turn is still
  kept under the version it names.
- **The shell's own refusal.** From the built wait for a command in flight right before its installer (an install, or
  a way back after its verdict `failed`), the shell refuses every new command for its devices and answers the hub that
  the till is updating (section 8), until it says `started` under the version it installed or went back to, or calls
  the install off and gives the turn back (rows 67, 78). The hub refuses the same from its yes and from the verdict
  `failed`: neither is enough alone.
- **A kept word is said on every report (every 15 seconds) until it is acknowledged**: `started`, `give_back`, the
  verdict. Ask for the turn again only once a `give_back` is acknowledged.
- What each acts on:
  - `started` from `installing` (or a sealed `confirmed`, or `asked` at start): the refusal ends. Said from a yes kept
    but never sealed: `ack: true, acted: false`.
  - `started` at `going_back` under a version other than the turn's: the turn that failed ends.
  - `verdict: passed` (from `started`) ends the turn, with or without `printerAnswered`; without it the next till with
    a device waits (`printer_unproven`) until a printer answered under the version.
  - `verdict: failed` (from `started`): the rollout of that version stops in this shop, and the till keeps the turn
    (`going_back`) until it says `started` under the version it went back to. Its printing is refused again from this
    verdict (#1434 mend 1: a way back counts as an install), until that `started`.
  - `verdict: back` (from `installing`, `started` or `going_back`): it is kept, the rollout of that version STOPS in this
    shop, and the turn ENDS at once (its printing is refused no more).
  - `give_back` (from `asked`, `confirmed` or `installing`, or an own legacy hold): the turn ends, and the refusal with
    it.

## 5. Waiting, taking back, and silence

- **Taken back:** a turn at `asked` or `confirmed` with no word for 2 minutes is free again (its refusal ends), only
  while `installing` is not acknowledged.
- **Go on without it** (the Desktops page; not the shell's): only for a silent holder: at `installing` 15 minutes from
  its install, at `going_back` 15 minutes from its verdict `failed`, and in both only while it was not heard from
  (report, heartbeat, socket) within 90 seconds on the version it installs from; at `started` 15 minutes from it; or a
  first till that has not gone. The turn passes on: its words are words of an earlier turn from then (`installing`
  `ack: false`, every other word `ack: true, acted: false`). If its printing was refused, its devices STAY refused
  until the till says `started`, `give_back` or a verdict naming that turn, or any word of a later turn of its own is
  acted on, or an admin releases its devices, revokes the till or moves a device off it.
- **A kept word never acknowledged** may be given up after a day: the turn it named is long over. But a till gone on
  without while refused prints again only as said above, so keep such a word as long as you can.

## 6. At the shell's start, and on `own_turn`: one rule

The shell keeps the name and version of the turn it confirmed (section 3) before it says `installing`, and the step it
has reached (`confirmed`; `installing` once acknowledged, kept before the installer starts; `started`; `going_back` once
its verdict `failed` is said), across a restart, until the turn's last word is acknowledged. At its start, with a kept
name, it says that turn's word before it asks for any turn. If it lost the name anyway (its install aborted and its
memory with it, a disk restored), its next ask is answered `own_turn` with the name, the version, the step (and
`backTo` at `going_back`). The two cases follow ONE rule: by the step (the kept one, or `own_turn`'s) and by the
version the shell runs now, it says, naming that `turn`, on its next report:

| Step | It runs the turn's `version` | It runs another version |
|---|---|---|
| `confirmed` (a kept name only: the hub answers no `own_turn` at `confirmed`, an ask ends it) | `started` with `version`, then its check and its verdict, as at `installing` | `give_back`: no installer of that turn was started (it starts one only after keeping that `installing` was acknowledged) |
| `installing` | `started` with `version`, then its check and its verdict (`passed`, `failed` or `back`) | **Only once it knows that no installer of that turn runs or can still start** (below): `give_back` when the turn's version never ran here (row 42: the installer did not take, or never ran; the turn passes on, and the till asks again later); `verdict: back` when it ran and the shell went back by itself. Before it knows: nothing. |
| `started` | its check, then `verdict: passed` or `failed` | `verdict: back` (it went back by itself) |
| `going_back` | its way back again (an install: the same rule of the installer), then `started` with the version it went back to | `started` with the version it runs, once it knows that no installer of the way back runs or can still start |
| any, with `legacy: true` (`own_turn` only: a hold of its own, taken by a shell from before the turn) | (never: an ask whose `runs` is the hold's version ends it) | `give_back`, once it knows that no installer of that version runs or can still start |

Then it asks again once the word is acknowledged (`retryAfterSec` is 0). Never `installing` for such a turn (section 4).

**No installer of that turn runs or can still start.** The hub trusts the word: a `give_back` or a `verdict: back`
ends the turn and the refusal of the till's printing at once, and the next till may be given the turn. So the shell
says either only when it KNOWS that no installer of that turn runs now, nor can start later. It knows it when one of
these holds:

- **It holds a lock that the installer takes for its whole run**: while the shell holds it, none runs and none can
  start.
- **It saw the installer's process end**: the process it started for that turn, by the process id and the start time
  it kept on disk before starting it, is gone; and it first dropped every install of that turn it had queued, so
  nothing of its own can start one later.

By platform:

- **Windows** (the per-user NSIS installer, which the shell starts as a process of its own and exits for; the installer
  closes a running shell, installs, and starts the app again): the installer's process has ended, read by its id and
  start time, or a lock the installer holds for its run is free and held by the shell. A shell the installer started
  again may run before that process has exited, and a person may start the old shell while the installer still runs:
  it looks every time.
- **macOS** (the app replaced in place by the shell's own process, which then starts again): the process that
  installed is the shell of before; it has ended, read by its id and start time, so nothing of it runs.
- **Linux** (no manifest is offered today): a package installed by the system's package manager holds that manager's
  lock while it runs, and the shell holds the same lock or sees the manager's process end; an image replaced in place
  by the shell's own process is as on macOS.

**Otherwise it says NOTHING of that turn**, and asks again at its next report (15 seconds), looking again each time.
Meanwhile the hub answers `own_turn` at every ask and keeps the till's printing refused and the gate of the server's
own update held, since it is never told the turn is over. A till heard from on the version it installs from is not
silent, so *Go on without it* waits too: an installer that never ends is a person's to end at the till.

## 7. The hub's notice: `desktop:update`

On the shell's socket: `{ "type": "desktop:update", "by": "admin" | "turn" }`.

- `admin`: an admin's *Update now* or *Update all*: check now and install even where automatic updates are off, still
  asking for the turn and waiting for it.
- `turn`: the turn is free. A till that waits for its turn (or holds an admin's request it could not take yet) asks
  again at once; any other does nothing.
- No `by` (a hub from before #1416's mend 2): take it as `admin`.

It is said at once on the socket that holds the till, and at its next heartbeat or connection on another pod (within 2
minutes); a turn's notice never replaces an admin's request still being delivered.

## 8. A shell from before the turn, and the report

- **Without `turn=1`** the manifest request gets the turn when it is free, and 204 while another till holds it. It is
  held 20 minutes at most from its last request answered with the version. Once the till reports that version, the turn
  ends: at that report, as passed, when the report carries `seq` (the new version is a shell of the turn); otherwise 5
  minutes after it.
- **`seq`** on a report (the shell's report counter) says the version is a shell of the turn.
- **`updateWait`** on every report: `{ "version", "since" }` (since when a fetched version waits for a free moment), or
  `null` when nothing waits. The Desktops page marks a till after a day, and gives the advice after three.
- **A command the bridge refuses while updating:** `{ "type": "fiscal:response:error", "commandId", "error":
  "till_updating" }`. The hub reads `error` as text only.

## 9. The codes

**Refusals of the first question** (`reason`): `not_offered`, `stopped`, `passed` (this till passed this version),
`turn_held` (+`holder`: another till holds a turn, of this version or another), `first_till`, `below_min_first`,
`way_back_needed`, `printer_unproven`, `server_on_trial`, `sells` (+`why`), `cloud_at_start`, `home_elsewhere`, `busy`
(out of tries, 10), `runs_version`, `own_turn` (+`turn`, `version`, `step`, `legacy`?, `backTo`? at `going_back`; 0);
on the cloud, `no_turn` (an answer of its own, not a refusal).

**Refusals of the second question:** `stale`, `taken_back`, `stopped`, `sells`, `server_on_trial`, `receipt_open`,
`busy` (0 or 10), `home_elsewhere`.

**`retryAfterSec`:** 60 for every refusal but `busy` (10, or 0 where the till's devices may stay refused until it asks:
the deadline once the turn was read, a yes kept late, a kept yes met, or any `busy` whose end of the turn may not have
landed, #1434) and `own_turn` (0; a shell that cannot say its word yet asks again at its next report, section 6).

**Printing refused** while a till holds its turn (from its yes until `started`, and from its verdict `failed` until
`started` under the version it went back to), and for a till gone on without until it is heard from: `409 { "code":
"till_updating" }` at the doors; at the device, a refused print in our own words. A device turn that cannot read the
record within 10 seconds prints nothing either (#1434): the device is reported busy (`device_busy`) in our own words.

**The Desktops page** (not the shell's): *Go on without it* answers `409` `holder_not_silent`, `turn_changed` or
`nothing_to_skip`; "Release the devices of …" answers `409 nothing_refused`, and 404 for a till not of the org. A move of
a fiscal device onto a till in its turn: `409 till_updating`, and nothing of that request is written (#1434).

## The waits, in one place

| Wait | Length | Whose |
|---|---|---|
| The shell's wait for an answer to a question | 10 s | the shell |
| A first question asked again after no answer | 10 s | the shell |
| The hub's answer to the second question, from its arrival | 8 s | the hub |
| The yes's own budget, from its first device's part | 7 s | the hub |
| A turn at `asked` or `confirmed` taken back without a word | 2 min | the hub |
| The acknowledgement of `installing`, else no install | 50 s | the shell |
| A kept word said again | every 15 s | the shell |
| A refusal's `retryAfterSec` | 60 s | the hub's answer |
| `busy` | 10 s, or 0 | the hub's answer |
| `own_turn` | 0 | the hub's answer |
| An `own_turn` whose word the shell cannot say yet: asked again | at its next report, 15 s | the shell |
| The device's turn's read of the record, else nothing prints | 10 s | the hub |
| Silent holder: from its install, its way back or its `started` | 15 min | the hub |
| Heard from (on the version it installs from) | 90 s | the hub |
| A legacy hold from its last manifest | 20 min | the hub |
| A legacy turn after its report without `seq` | 5 min | the hub |
