# The turn's protocol: what a till's shell says to its hub, and what it does on each answer

**Status:** built, the hub's side (FR-20 B56, #1287: #1416, #1427, #1434; the printer proven by the hub's read of the
device, #1476; a crash loop stops the rollout, #1488; a stop holds the version back on the cloud too, #1501, and before anything failed, #1506;
the check after an update, #1288; a way back that is asked, #1288; an install at the shell's start, FR-20.131, #1289). **This page is the protocol**: the one
text the shell (`packages/desktop/src-tauri`, #1418) aligns to. The design it serves is
[Updates without a gap](updates-without-a-gap.md), "When a till installs", "One till at a time" and "The check after an
update" (its verdict *Back*), and its rows of "What can go wrong" (36, 37, 39, 41, 42, 67, 71, 78, 84, 88, 89, 90). A
change of the protocol changes this page in the same pull request, whose body ends with `PROTOCOL CHANGED in #<n>: …`
naming what changed here.

The hub's code: `packages/services/src/biz/desktop/till-turn.service.ts` (the first question, the words, the
printer's proof by the device), `till-turn-stop.ts` (whether a rollout is stopped, as the cloud reads it),
`till-turn-confirm.service.ts` (the second question, of an install and of a way back), `till-turn-page.service.ts` (the
Desktops page's actions), `till-turn-crash.service.ts` (a reported crash loop), `till-turn-check.service.ts` (the check after an update),
`till-turn-went-back.service.ts` (a way back to a shell that says no word of its turn), `till-turn-back.service.ts` (a way back that is asked, and a till that runs the version before again), `packages/api/src/controllers/desktop-v1.controller.ts` (the shell's routes),
`desktop-rollout.controller.ts` (the page's routes), `packages/api/src/lib/till-turn.ts` (the refusal and the parts of a
yes).

## What the turn is

The tills of a shop install a version one at a time, and never on a till that sells. One till of a shop (an org) holds
**the turn**, whatever its version. From the hub's yes at the second question until the till says `started`, and from
the hub's yes at its way back's own second question until it says `started` under the version it went back to (a way
back counts as an install, and asks as one: #1434 mend 2), or until the turn comes back, nothing prints on that till's
fiscal devices: the hub refuses it, and the shell refuses it too (section 4). Between its verdict `failed` and that
yes (the step `failed`) nothing is refused: the till sells, and keeps the turn.

**The printer's rule** (#1540): **the hub sells on no till whose printer it has reason to believe shut.** Of the two
refusals the hub's is the longer: it begins before the shell can hear the yes, and ends only by hearing the till. The
shell's ends by itself, before it says so. So a sale is refused with nothing written, or it prints.

Every request below is the desktop's own: `Authorization: Bearer <desktop token>`, as for every `/api/desktop/v1/*`.
Times are ISO strings, and every answer of `POST /turn` carries `serverTime`.

**Names.** `turn` is an opaque string of at most 64 characters (a UUID today), the hub's own; never a moment of the
till's clock. `version` is the semver string of the manifest, at most 40 characters. Every word of the holder names its
turn, and every word but `give_back` its version too.

**One shell.** The shell runs as a single instance on a till: a second start hands over to the one that runs and
exits, so one process asks, keeps the turn's name and says its words. A shell the installer starts again, or a person
starts while an installer runs, is that one instance once the old one has exited.

## 1. The manifest

`GET /api/desktop/v1/update?platform=…&current=…&turn=1`. A shell of the turn sends `turn=1`, is served the manifest
as before, and asks for the turn before it installs. Without `turn=1` the hub treats it as a shell from before the turn
(section 8).

## 2. The first question: ask

`POST /api/desktop/v1/turn`

```json
{ "step": "ask", "version": "1.2.3", "runs": "1.2.2", "wayBack": true, "atStart": false, "startInstall": false,
  "seq": 41, "window": { "open": false, "since": "…" } }
```

| Field | Meaning |
|---|---|
| `version` | The version fetched and verified; it must be the one offered. |
| `runs` | The version the shell runs now. Send it on every ask (#1427). |
| `wayBack` | The version before is kept on disk (the first till of a version needs it). |
| `atStart` | Asked at the shell's start, before its window and its bridges open ("At the shell's start", below). |
| `startInstall` | It installs this version at its next start, if it does not now. The cloud then gives it its turn there alone. Said by the per-user Windows build that keeps its way back, until a start has handed that version to its installer or three starts missed it; false from every other. |
| `seq` | The question's number (#1540), of the reports' own counter, kept across starts and taken as the question is sent. The second question carries it too. |
| `window` | Optional: the till's window, as on the report. |

The answers:

| Answer | What the shell does |
|---|---|
| `{ "answer": "yes", "turn", "version" }` | It holds the turn at `asked`. It has 2 minutes to say its next word (the second question, or `installing` at its start), or the turn is taken back. A first question asked again while its turn is at `asked` (same version) gets the same name. |
| `{ "answer": "no", "reason", "retryAfterSec", "holder"?, "why"? }` | Ask again after `retryAfterSec`, or at once on `desktop:update` with `by: "turn"` (section 7). The codes are in section 9. |
| `{ "answer": "no", "reason": "own_turn", "turn", "version", "step", "legacy"?, "backTo"?, "retryAfterSec": 0 }` | Its OWN turn is past its yes (#1434): say the word that ends it, naming that `turn`, by the rule of section 6 (which may be to say nothing yet, or at `failed` to ask the way back's second question), then ask again once it is acknowledged. |
| `{ "answer": "no", "reason": "turn_ended", "turn", "version", "retryAfterSec": 10 }` | A turn of its OWN that the hub ended while it refused the till's printing (an Administrator's *End this till's turn*, or *Go on without it*; #1434 mend 4): no new turn is given while that refusal is kept. Say that turn's word, naming it, by section 6, "A kept turn the hub has ended" (answered `acted: false`, which frees the refusal), then ask again. |
| `{ "answer": "no_turn" }` | The cloud, asked not at its start, by a till that holds no turn, of a version whose rollout is not stopped (#1501): install under the rules as built, as under a hub from before the turn. |

The checks of an ask, in the hub's order (the first that answers ends the ask):

1. **Its own turn at `installing`, `started`, `failed` or `going_back`, of any version**, is answered `own_turn` by its
   name, its version and its step, and at `failed` and `going_back` the version it goes back to (`backTo`, when its
   verdict said one). It is never answered `turn_held` with itself as the holder. This comes first, on the cloud too
   (#1434 mend 2): a shell's ask at its next report, not at its start, gets its own turn, never `no_turn`. Nothing
   changes on the hub: its printing stays refused while the turn refuses it, until its word (section 6).
2. **Its own legacy hold** (a shell from before the turn on this till was given the turn by its manifest request): with
   `runs` equal to the hold's version, the hold ends as passed (that install is done) and the ask goes on; otherwise
   (no `runs`, or another version: that install may still run) it is answered `own_turn` with `legacy: true`, and a
   `give_back` naming it ends it (section 6).
3. **A turn of its own the hub ended while it refused** (#1434 mend 4): the till's devices are still refused for it
   (section 5), and it may still be installing under it. Answered `turn_ended` with that turn's name and version, never
   a new turn (on the cloud never `no_turn`), until a word naming THAT turn frees it (`started`, `give_back` or a
   verdict, `acted: false`) or an admin releases its devices. A word of a later turn frees nothing: there is none.
4. **On the cloud, an ask not at the shell's start** is answered `no_turn` (`cloud_at_start` when it says
   `startInstall`): the cloud gives a turn only at a shell's start. Before `no_turn` two things are read, whether the org
   is written here, and whether the version's rollout is stopped in it (#1501):
   - **the org's home is its own server, or a move has frozen it** (PROTOCOL CHANGED in #1287's mends): `home_elsewhere`
     (60): the shell waits, sells, and asks again. Its order and its stops are its own server's, and two tills would install
     at once on two servers' words. The till gets on when it is pointed at that server, by the instruction it is given at
     its next connection or heartbeat, or paired with it by hand where lgrai.app does not know its address: its next ask
     there gets its turn. A move called off, or back, and the cloud answers it again. Until then it keeps its version;
     an installer run by hand is held by nothing;
   - **stopped**: `stopped` (60), as on an org's own server, so the shell waits, sells, and asks again. Its own turn at
     `confirmed`, or of another version at `asked`, ends first, as at check 5. *Release again*, or a newer version
     offered, and the next ask is answered `no_turn` again;
   - **not read within 3 seconds, or not at all**: `busy` (10). The version may be the one that crash-loops, so it is
     never given on a guess; the shell waits, sells, and asks again;
   - **an ask of the version the till runs** (`runs` equal to `version`) is answered `no_turn` whatever the rollout: a
     shell whose way back cannot run asks so to learn whether the hub still holds its turn (0.1.18), and reads
     `no_turn`, never `stopped`, as "it holds none".
5. **Its own turn at `confirmed`, sealed or not, of any version, and its own turn of another version at `asked`** are
   ended by their name (a yes the shell did not hear is never trusted, #1427), and the ask goes on through every check
   below, a turn given afresh under a NEW name. This comes before the checks of the version (#1434 mend 1): nothing
   was installed under that yes, so an answer that gives no turn (`not_offered`, `runs_version`, `stopped`, `passed`)
   never leaves the till's printing refused for the 2 minutes until it would be taken back. **But not by an ask sent
   before that yes's own second question** (#1540: a lower `seq`, a copy of the first question that came late): it would
   free a yes the shell heard while its printer is shut. It is answered `busy` (10) and changes nothing, for the 2
   minutes from that yes, by which the shell has opened its printer or begun to install; after them any ask counts, so a
   till whose counter began again is not shut out. An ask with no `seq` (a shell from before it) counts as before.
6. `not_offered`: `version` is not the version offered.

   **An ask answered `no` leaves the till no turn of its own at `asked`** (#1540), whatever the reason but `busy` and
   `own_turn` (`no_turn` too): the shell forgets the turn at that answer, so a second question still on its way under it is
   answered `stale`, never a yes that nobody keeps. One sealed while the ask was answered ends with it.
7. `runs_version`: `runs` equal to `version`, and no record is made. Do not ask again for that version. An ask without
   `runs` never gets it.
8. On the version's record: `stopped`; `passed`; its own turn at `asked` of this version (the same yes, above); another
   till's turn, of this version or another, `turn_held`; the order (`first_till`, `below_min_first`); `way_back_needed`;
   `printer_unproven`; `server_on_trial`; `sells`. Then the yes. A record that changed under every try: `busy` (10).

### At the shell's start (FR-20.131, #1289)

A version that is fetched, proven and kept with its way back installs at the shell's next start, before the till's window
and before any bridge opens. The shell proves the kept installer first, then:

1. **asks**, with `atStart` and `startInstall` true and its window said closed, **2 seconds in all**, its credential among them;
2. on the yes, keeps the turn at `asked` on disk, and puts the notice in the till's place (nothing to count down, no *Not now*);
3. says **`installing`** on its report, with no second question, **2 seconds** more;
4. on `ack: true`, keeps `installing` on disk and, in the same write, that a start tried this version; then the installer.

Anything else, and the till opens: another answer, none in time, a hub from before the turn (404), `no_turn`, the turn not
on disk, a way back asked meanwhile. A turn it was given is at `asked` on disk, whose word is `give_back` (section 6), said at
once. **A yes that comes after the 2 seconds** is kept at `asked` too, and given back; one that never comes the hub takes back
after its 2 minutes. An acknowledgement of `installing` that comes late starts nothing: its `give_back` ends the hub's `installing`.

**The hub refuses no print for it**, not at `installing` either: no bridge of the till is open. The version that starts under a kept
`installing` refuses its own commands until its word is decided, as after any install.

**Once per version.** A start that finds this version tried before asks nothing, and the shell's later asks say
`startInstall: false`: the cloud lets it install under the rules as built. Nor does a start ask with a turn kept at any step, a
way back asked, the running version on trial, the version refused here, or its last installer not taken.

**A start that misses** is counted on disk, for that version: no answer to the question or to `installing` (no network yet, a server
away or slow), a proof that fails or takes too long, a turn not on disk, the whole start past its bound, a fault. Nobody's word is a
miss: any answer of the hub (`sells`, `turn_held`, `stopped`, …), a way back asked meanwhile. **From the third the shell says
`startInstall: false`**, and the cloud answers `no_turn` (or `stopped`): the version installs as built, once the till's last fiscal
command is ten minutes old, its window open or not, or on a till that stays in use at the eighth attempt, after about 70 minutes, never
inside a receipt. After `no_turn` there is no notice and no *Not now*: LGR Desktop closes and opens again by itself. The starts ask on:
one that has its answer installs then. After three that were too slow on this machine no start tries that version, since each cost its
whole wait.

**A shell opened again while an installer of LGR's own runs** (one kept as `candidate_` or `last-good_`, of another version than its own)
leaves at once, before it counts as a start or opens anything (#1752): it runs from the very file the installer has to replace. What
stays is **the keeper**, a copy of the shell's program under another name, started before each installer. It shows that an update is made,
presses Retry when the installer could not write the file, and starts a till where none is there 10 seconds after the installer ended.
**An installer still at work after 2 minutes is ended**, counted from when the keeper first saw it. The app's file is then the version
before, or the new one with its Windows signature proven, or the version before is put back; and the till opens. Where another program holds the file, the keeper tries each
second for 30 seconds, then tells the person and tries on, every 10 seconds, until a till runs. Its turn's word is decided as ever (section 6): no installer runs.
A keeper whose installer is not there within a minute leaves, with the till open; another is started when that installer does start.

**After `cloud_at_start`** the shell asks again after 4 hours, or at once on an admin's `desktop:update`: only a start or a newer
version changes that answer.

## 3. The second question: confirm

Ask it after the notice to the person (10 seconds, with *Not now*), when the till is about to install, or about to go
back (its turn at `failed`: "The way back's second question", below).

```json
{ "step": "confirm", "version": "1.2.3", "turn": "<turn name>", "seq": 42 }
```

**The shell keeps the turn on disk at `asked` right before it sends an install's** (#1540), and asks nothing when it cannot.
A yes it never heard, its answer lost and the shell or the machine stopped before it could ask again, is then given back at
its next start (section 6), with automatic updates off too. A `no`, or an answer of the first question asked again (but
`busy`, which may have ended nothing), ends what is kept.

**The shell waits 10 seconds for its answer.** The hub answers within 8 seconds of the request's arrival
(`CONFIRM_ANSWER_MS`, noted before the token's check).

| Answer | Meaning, and what the shell does |
|---|---|
| `{ "answer": "yes", "turn", "version" }` | From now on the till's devices refuse to print (`409 till_updating` at the doors, a refused device turn). **Keep the turn's name and version on disk now, before `installing`, across a restart** (#1434). Then say `installing` (section 4). At a way back: keep `going_back`, then go back. |
| `no` + `stale` | Not this till's turn, not of that version, or a turn at a step that takes no second question (`installing`, `started`). It ends nothing. For a turn the shell keeps (a way back, or a turn told by `own_turn`): the hub ended it while it refused nothing, section 6, "A kept turn the hub has ended". |
| `no` + `turn_ended` (+`turn`, `version`; 10) | Asked before anything of the named turn is read (#1434 mend 4): the hub ended a turn of this till while it refused its printing (End, or *Go on without it*), the `turn` it names, and gives no yes until that turn's word (section 2, check 3). Nothing is kept or ended by it. Say that turn's word by section 6, "A kept turn the hub has ended", then ask again (an install's from the first question). |
| `no` + `taken_back` | More than 2 minutes passed without a word (an install's only). |
| `no` + `stopped` | The rollout of that version is stopped in this shop (an install's only: a way back's rollout was stopped by its own verdict). |
| `no` + `sells` (+`why`) | A sale or a storno is in hand on this till. |
| `no` + `server_on_trial` | The shop's server is under its own watch, or cannot say. |
| `no` + `receipt_open` | The process that holds one of its devices said a receipt is open there. |
| `no` + `busy` (+`retryAfterSec` 0 or 10) | The hub could not keep the yes in time (its seal may have landed: below), a device's holder could not be said in time or held it until just now, a device was moved onto the till, or a yes already kept was met (an install's: a confirm repeated or racing; a way back's: one not sealed). |
| HTTP 503 `{ "code": "busy" }` | The token's check could not be made in time (before any step of the turn). |

- **At an install's second question, every `no` but `stale` ends the turn** (a `busy` whose seal landed: by the ask
  that follows it at once, below). Nothing is refused on the till's devices because of it, nothing is installed, and no `give_back` is needed. **Never confirm again**: ask again from the first
  question. `stale` ends nothing: the turn it names is not this till's, or is at a step past the second question, whose
  word section 6 says.
- **At a way back's second question, no `no` ends the turn**: it stays the till's at `failed` (below).
- **After `busy`, ask again after `retryAfterSec`**: `0` means at once, because the till's devices may stay refused
  until it does; `10` otherwise. After any other `no`, after `retryAfterSec` (60), or at once on `desktop:update`.
- **A yes sealed whose answer came too late stays** (#1434 mend 3). The hub seals a yes, then answers; when the seal
  lands but its answer comes past the deadline, the answer is `busy` with `retryAfterSec: 0`, and the hub never undoes
  that seal: the till's printing stays refused by it. At an install's, the till's first question, asked at once, ends
  that yes by its name (it was never heard: section 2, check 5) and the refusal with it. At a way back's, the second
  question asked again is answered `yes` (below). A yes kept and not sealed is undone by the hub (an install's turn
  ended; a way back's back to `failed`), and a seal after that matches nothing.
- **No answer within the 10 seconds, or the request failed on its way:** the yes, if there was one, was not heard,
  and is never trusted. Ask again from the first question at once. The hub ends the till's own `confirmed` turn at
  that ask and gives a turn afresh under a new name. Never install under the old name: its `installing` is `ack: false`.

**Any other HTTP answer, to either question, is no answer** (#1434 mend 1): a status that is not 200, the 503
`{ "code": "busy" }` of the token's check (it could not be made in time, before any step of the turn) among them, or a
body that cannot be read. Only the desktop's own credential answers (`desktop_revoked`, `key_rotated`, as on every
route) are handled as on every route. After no answer to an install's **second** question: ask again from the first
question at once, as above. After no answer to the **first** question: ask again from the first question after 10
seconds (a yes that was lost is answered again with the same turn while it is at `asked`). Never confirm a turn whose
first question got no answer. After no answer to a **way back's** second question: below.

**The shell refuses nothing while the second question is asked** (#1540; before it, #1434 mend 3 had it begin no new
command). A receipt is a dozen commands and more: one begun in the notice goes on while the question is asked, the hub
answers `sells`, and a shell that refused in between would cut that receipt off, its sale booked. What keeps a new document
from starting is the hub's own yes: from it the doors and the devices' turns refuse, and it is given only when no receipt is
open on any of the till's devices. The shell's refusal begins after that, once the yes is kept (section 4). A question that
gets no answer, or `busy` with `retryAfterSec: 0`, is asked again at once (an install's from the first question, whose answer
ends the yes that was kept; a way back's second question again).

**The way back's second question** (#1434 mend 2; the design's verdict *Back*, rows 36, 37 and 67). After its verdict
`failed` (section 4) the till keeps the turn at `failed`: the rollout of that version is stopped in this shop, no other
till takes a turn, the gate of the server's own update stays held, and **nothing is refused**: the till sells on the
version that failed. The shell keeps Y and X's installer, and goes back when the till is free (no sale or storno in
hand, and the built wait for a command in flight, its own look), after the notice, by the same second question:
`{ "step": "confirm", "version": <the turn's version>, "turn": <its name> }`.

- The hub makes the checks of an install's second question (`sells`, `server_on_trial`, each device's part and
  `receipt_open`, the yes's budget, the till's devices read again, the seal), but not the rollout's stop, which that
  verdict made. Its yes keeps the turn at `going_back` and refuses the till's printing from that yes until `started`
  under the version gone back to; from its built wait the shell refuses its own too (section 4). Keep `going_back` on
  disk, then go back by the installer of the version before, under the rule of the installer of section 6.
- **A way back's yes is never given back** (`give_back` at `going_back` is `ack: true, acted: false`). If the built wait
  for a command in flight puts the way back off after the yes, the shell keeps refusing and looks again until it goes
  back: its refusal lets no new command begin, so the one in flight is the last. A way back that cannot be made at all
  (its kept installer invalid, row 44) leaves the till's printing refused until a person acts, after a look at the
  till: an Administrator's *End this till's turn* (section 5), then "Release the devices of …" (#1434 mend 3: the end
  keeps them refused).
- **A `no` ends nothing**: the turn stays at `failed`, its printing not refused. Ask again when the till is next free,
  and not before `retryAfterSec`. Never ask the first question for it: an ask is answered `own_turn` at `failed`.
- **No answer, any other HTTP answer, or `busy` with `retryAfterSec: 0`:** ask the second question again at once. A way back's yes already sealed, asked again (its answer lost, a `busy`
  past the deadline whose seal landed, or a copy that arrives late), is answered `yes` again: the hub has refused the
  till's printing since that yes, never undoes it (#1434 mend 3), and a late copy changes nothing under a way back that
  runs. **The way back's gate clock** (#1434 mend 4): that answer moves the time of the way back's yes (`wayBackAt`)
  forward to it, never back (a late copy older than it moves nothing), so the gate of the server's own update and the
  holder's silence (section 5) count their 15 minutes from the latest `yes` the till was told. It only lengthens those
  holds; the refusal stays as it is, and nothing else is renewed. One kept and not sealed (a confirm that gave up or
  races) goes back to `failed`, answered `busy` with `retryAfterSec: 0`: ask again at once, and that question makes the
  checks afresh. The hub answers no
  `stale` for the till's own turn at `going_back`. Once an Administrator ended it or it was gone on without, its
  printing was refused, so the answer is `turn_ended` naming it (#1434 mend 4; section 6, "A kept turn the hub has
  ended").

### The second question of a till with no turn (FR-20.141, B59, #1290)

A till that somebody else installs (the per-machine build) takes no turn. Its installer waits for the shell's word, and
the shell asks this first (`outside.rs`, FR-20.143). The first release after 0.1.18 carries such an installer.

`{ "step": "confirm", "version": Y, "question": string(16 to 64), "seq": n, "window": … }`: `question` is a name the shell draws
for this question, and there is no `turn`. The answers are those of section 3, `turn` in them being the question's name.

- `yes`: kept in the rollout's record (`yeses`) by that name. Asked again by the same name it is the same yes, while it
  stands: 2 minutes with no `installing`, then `taken_back`. After `installing` it is `stale`: one yes, one installer.
- `sells`, `server_on_trial`, `receipt_open`, `busy`: as for an install. Nothing is left refused.
- A new question of the till ends its earlier ones. A copy of an earlier one that comes late (a lower `seq`) is `stale`
  and ends nothing: for 2 minutes after a yes, for 15 after its `installing`. Past them, numbers that began again are heard.
- No device is moved onto the till while its yes stands (409 `till_updating`), as in a turn. One moved off it is free at once.
- Its words go on `PUT /self` as a turn's do, the question's name in `turn`: `installing` (acknowledged only while the
  yes stands; from then nothing but the till's word ends the refusal), `started`, `give_back`. A word of another question
  is acknowledged and does nothing, but `installing`, which then gets `ack: false`.
- From 2 minutes after `installing` a refused seller is told that an administrator can release the devices.
- No word of how it ended for 15 minutes after `installing`: the Desktops page says so (the till may be seen meanwhile: the old shell stays up), and an administrator may release its devices. Its
  later `started` is acknowledged and changes nothing. The gate of the server's own update times the install from `installing`.
- **A server put back to a version from before this** cannot end a yes past `installing`: it acknowledges `started`, does
  nothing, and its page shows none. Going forward again ends it (the page offers the release), or, by hand once somebody
  looked at the till itself, with its `orgId` and `END = ISODate('9999-12-31T00:00:00Z')`:
  `db.desktoprollouts.updateMany({ orgId, 'yeses.until': END }, { $pull: { yeses: { until: END } }, $inc: { rev: 1 } })`.
- **An older hub** drops `question` and answers `stale`: no yes, so the installer ends with "try later" while a shell runs.

| Older | What happens | Known by |
|---|---|---|
| the shell that runs (0.1.18 and before), its installer new | it acknowledges nothing, so after 5 seconds the installer goes on, also while the till sells, as before B59. The old shell runs on beside the new file; its program is kept in `previous\` | tried on a runner with the released 0.1.18 |
| the version in `previous\` (0.1.18) | the new one's start guard starts it, with no installer and no question for rights, and writes for it that it runs there, so the next installer leaves it | tried, as above: the third start of a version that ends, and a later one |
| the installer (0.1.18 and before), the shell new | nothing asks: the file is replaced under the shell, which sells on; `previous\` stays as it is and nothing uses it | read |
| the hub, the shell new and running | `stale` to the question, so "try later" at every try, until the server is updated or the shell is closed. It says nothing of sales: the shell holds its object for its own commands alone | tried on the server of 0.1.18 |
| the hub, the shell closed | the installer goes on after 5 seconds; a later `started` is acknowledged and does nothing | tried, as above |
| the shell, the hub new | no word on its socket, no question, the answers it had | tried: 45 random orders against master |
| the hub, put back after an `installing` | above: "A server put back" | tried on master |

**Whether the till sells**, on the presence socket: a shell that says `"sells": true` in its `desktop:auth` is sent
`{ "type": "desktop:sells", "sells": boolean }` at its sign-in and when the answer changes (looked at every 15 seconds).
An answer the hub cannot read is told as `true`. It only decides which object the shell holds: the question above
decides the install. An older hub ignores the field and says nothing.

### A way back that is asked (FR-20.128, #1288)

A person at the till, or an administrator on the Desktops page, sends a till back from the version it runs (`Y`) to the one it
keeps (`X`), with no failed check. The same first question serves a till whose check failed after its turn was given back
(`printer_owed`, `held`), or that had none (the cloud). It is a turn like an install's: one till at a time, never one that sells.

**What the till can go back to**: `wayBackTo: string(<=40) | null` on every report: X while its installer is kept, was verified when
it was kept, and X is not refused, else null. Not said is null: a shell from before this is never offered a way back. A hub from
before it drops the field.

**The first question**: `POST /turn` with `back`, and never `wayBack`, `atStart` or `startInstall`:

```json
{ "step": "ask", "version": "Y", "runs": "Y", "seq": 41, "back": { "id": "…", "by": "person", "to": "X" } }
```

- `by: "person"`: `id` (at most 64 characters) is drawn once for each press, and kept over every repeat of the question.
- `by: "admin"`: the id of the administrator's ask.
- `by: "check"`: the id of the failed `updateCheck`, once the hub has acknowledged that check with `outcome: "back"`.

It is given whatever the rollout's state is, on the cloud too, and at any moment, not only at the shell's start.

| Answer | What the shell does |
|---|---|
| `yes` + `turn`, `version` = Y | It holds a turn to go back in, at `asked`. The notice of 10 seconds (*Not now* = `give_back`), then the second question within 2 minutes. |
| `turn_held`, `server_on_trial`, `home_elsewhere` (60, asked before anything else), `sells` (60, + `why`), `busy` (0 or 10) | It waits and sells on Y, its page says what it waits for, and it asks again after `retryAfterSec`, or at once on `desktop:update` with `by: "turn"`. `busy` (10) also until the hub has its first report under Y. |
| `back_not_due` (60) | The hub knows no open ask of an administrator, or no failed check of this till, by that `id`. `admin`: it drops the ask. `check`: it says the `updateCheck` again once, then asks; a second `back_not_due` for the same check, and it asks no more: the till stays on Y and a person decides. Never said to a person. |
| `back_below_min` (60) | X is under the hub's minimum: it could not sign in. The till does not go back, and the person is told. |
| `stale` | `runs` is not `version`, or `to` is no version. |
| `own_turn`, `turn_ended` | As at any ask (section 6). But its own turn of Y at `started` or `failed` is answered `yes` by its name: it goes back inside that one, at `failed`. |

**A hub from before this** drops `back` and reads an ask of the version the till runs: `runs_version`, `not_offered`, `no_turn` on the
cloud, or `own_turn` of Y at `started` or `failed`; never a yes. This hub says none of those to a question with `back`, so by them a
shell knows that nobody orders its way back. A person's press: going alone is offered (below). A failed check: it stays on Y, and a
person decides.

**`sells` always says why** (`why`, never empty), at both questions:

| `why` | What it is |
|---|---|
| `receipt_open`, `sale_in_hand`, `storno_in_hand` | Known: a receipt open on its device, a sale, a storno. The shell names it as that. |
| `cloud_window_open` | Its LGR window is open, on the cloud. The shell says "close the LGR window", with a button that does it, by way of that page's own question about what is not finished in it. |
| `page_unheard` | Its page has said nothing since its window opened. The shell loads the page again, once; then it counts as the next row. |
| `receipt_unknown`, `hub_started`, `shell_reconnected`, `key_rotated`, `home_frozen`, `home_thawed`, `unknown` | The hub cannot tell. Most pass by themselves within 90 seconds. |

**A lasting no to a person**: where for 10 minutes since the press every answer was `home_elsewhere`, `server_on_trial`, or `sells`
of the last row alone, the page offers going alone, after the same second yes. Never on `turn_held` (another till installs), nor on
a `sells` that names something known.

**The second question** is the way back's, above, and its yes the same: `going_back`, sealed, never given back while an installer may
run, said again when asked again, nothing printed until `started` under X. X's installer is verified BEFORE it: one that is not valid
never asks. A turn given at `asked` differs in one thing: **a `no` ends it** (`sells`, `server_on_trial`, `receipt_open`, `busy`, and
`taken_back` after 2 minutes), so that the next till goes, and the shell asks again from the first question with the same `back.id`
after `retryAfterSec`. No answer, or `busy` with 0: the second question again at once; `stale` then means that the turn ended. At
the yes the shell keeps `going_back` on disk with the turn, Y and X, takes the built wait for a command in flight, refuses every new
command, and goes; it says no `installing`. X says `started` with the turn and its own version once no installer runs.

**A press called off** (*Not now*, *Call it off*, a restart that ends the press, a withdrawn ask) before that yes: `give_back` with the
turn, until it is acknowledged.
- A turn given at `asked` ends, and the next till goes.
- The till's OWN turn, asked to go back inside its check: it returns to `started` (`acted: true`), and its check goes on, on disk too.
- The till's own turn whose check FAILED stays at `failed` (`acted: false`): nothing was called off.
- `acted: false` may also mean that the hub stands at `going_back` by a yes the till never heard. So the shell then says
  `back_not_made`, reason `called_off`, which ends that yes and does nothing at any other step.
- `stale` at the second question of the till's OWN turn, asked by a press or an ask alone: that turn is at `started` again (*Release
  again*, a withdrawal), or over (its check passed). The shell keeps it at `started` and says its verdict once it has one.

A shell starts no way back that no open press, ask or failed check stands for: it looks right before the second question, after its
answer, and after the notice. **A check that passes while the till's own turn is at `failed` by a press alone** counts as at `started`:
`verdict: passed`, or an `updateCheck` that is `proven`, ends the turn, and the press asks again from the first question. One that
fails keeps the turn for the way back, as after any failed check; so does one that had failed before the press.

**While the yes to a way back's second question is being made** (it takes seconds, and is not said yet), `verdict: passed` and `failed`,
`give_back` and `back_not_made` of that turn get `ack: false`, and nothing is done: the shell says them again, and the hub takes them by
what came of the yes. `verdict: back`, and `started` under X, are taken at once.

**A way back that could not be made.** The yes to a way back's second question, after a failed check too, carries `"notMade": true`:
this hub knows the word below. To a hub that does not say so it is never said (an unknown step costs the whole report): the shell
goes on refusing, its page says why, and an administrator ends the turn. In this order:

1. The shell is certain that no installer of this way back runs and none will: its process never began, or has ended, and Y still
   runs. Not certain: it says nothing, and refuses on.
2. It writes that to disk: for this turn it starts no installer any more, over any restart.
3. Its OWN refusal ends at once, and the printer's port is opened again. It does not wait for the hub: an answer lost would leave the
   hub selling onto a shut printer (#1540).
4. Then it says on its reports, until acknowledged: `turn: { "step": "back_not_made", "turn", "version": "Y", "reason"?: string(<=40) }`.
   A server that went back since to a version from before this word refuses the report (422, `Invalid field "turn.step": …`). The
   shell then drops the word, as if it were acknowledged with `acted: false`, and sends the report again without it (#1671).

The hub, at `going_back` of that turn: the turn and its refusal end, the tills that wait are told, the rollout of Y stays as it was,
and the Desktops page says that this till's way back was not made, and why, until it runs another version or *Release again*
(`acted: true`). At any other step, or of a turn it ended: `ack: true`, `acted: false`. So is a copy that comes late, in the NEXT way
back of the same turn (the till's own turn keeps its name through several, #1724): its report's `seq` is below that of the second
question whose yes stands (the latest one answered yes), and by its `clientTime`, less the skew the hub keeps of the till's clock, it was
made before that yes. In every doubt the word counts: a number that is equal (a disk that takes nothing), lower but made after the yes
(the counter began again) or not there, and a time more than a day back (the clock was set back). After *Release again* the page says it no more. What brought it does not try again by
itself: an administrator's ask ends as `cannot` with the reason, the failed check gets `back_not_due`. A person may press again. The
check of a till that was asked inside it still passes it.

**The rollout of Y stops** (`stoppedBy: back`; the page names the till and who asked), **once for each cause**: as an administrator
asks; as the hub hears a person's press, whatever it answers, by its `id`; a failed check stopped it when it was said. The write that
gives the turn stops nothing, so *Release again* holds against a press that waits, however often it is given its turn; a NEW press
stops it again. The page says at which till a person pressed, when last, and how often in 24 hours. While such a turn is held no
till takes Y, released or not. *Stop*, *Go on without it* and *End this till's turn* work as after a failed check. At `started` under
X the till counts as failed on Y, and as passed no more.

**The administrator's ask** (row 92). `{ "type": "desktop:go-back", "id", "from": "Y" }` on the presence socket: at once, at each
sign-in, or at the next heartbeat where another process holds the socket; once on each socket until it is acknowledged. It never
says to what. A shell from before this ignores it, and is never asked. The shell keeps it on disk, then says with every report
(every 15 seconds while it waits) until the answer has `wayBackAsk: "received"`, `wayBackAskId`:

`wayBackAsk: { "id", "answer": "taken" | "other_version" | "cannot" | "withdrawn", "reason"?: string(<=40) }`

- `taken`: it goes when it is free, by the first question with `by: "admin"`, with automatic updates off too. The same id said again:
  `taken` again, and nothing else. *Not now* puts it off by the built time, and never ends it.
- `other_version`: it runs another version than `from`, and does nothing.
- `cannot`: X is not there or cannot be used (`no_rollback_kept`, `kept_installer_invalid`, `back_below_min`); it may follow a `taken`.
- `withdrawn`: it dropped an ask that was taken back.

An `id` the hub does not know is acknowledged. The ask ends when the till reports another version than Y, acknowledged or not. It is
offered to an Administrator alone, with a reason, audited, and only for a till that said a `wayBackTo`.

**Withdrawn, asked again, released.** An Administrator withdraws an open ask until its turn is given (audited), and may then ask
again: a new id. ***Release again* ends every open ask** to go back from that version, and the turn of one that has not had its
second yes: the shop wants the version, and the page's dialog says so. A till whose yes was said still goes. To a shell that said
`taken` to an ask so ended, or says it later, the hub says `{ "type": "desktop:go-back-withdrawn", "id" }`, once on each socket until
the shell acknowledges with `answer: "withdrawn"`. A question with such an id is answered `back_not_due`.

**Alone** (row 88), for a person's press only: offered where nobody can order it (a hub from before this), after a lasting no (above),
or with **no answer** to either question. That is: no connection, a time-out of 10 seconds, or 502, 503 or 504. A refused credential
or a 500 is said as what it is, and going alone is offered after the same second yes, in words that are true for it. The second yes
says that no other till was asked and that a receipt of the back office may be cut. It asks the server once more first, and an answer
voids it. Then the till goes with no yes of the hub, so under no refusal of the hub's, after the built wait for a command in flight.
Not made: it sells on Y again as soon as steps 1 and 2 above are done, and owes its next report alone. X says of a turn it keeps, at
whatever step: `verdict: back` with `version: Y` and `reason: "back_person"`. With no kept turn, its report of X is enough. What the
hub makes of that till's reports:

| X reports | The hub |
|---|---|
| `verdict: back` of the turn it holds, a turn to go back at `asked` included | The turn ends, the refusal with it, and the rollout of Y stops; but not again for a press it was given that turn for. |
| `verdict: back` of a turn the hub has ended | `acted: false`: its devices are freed, no turn changes, and **the rollout of Y stops**, once for that turn. |
| No word, and no turn past its first question; the hub knew it on Y (its last report, `passed`, a check) | The rollout of Y stops (`back_unsaid`). It counts as passed no more, its check holds the rollout no more, and a hold of a shell from before the turn ends, never as passed. A report that came late decides nothing: the next one does. |
| No word, and it holds a turn at `installing` or later | Nothing by that report: the word is owed (section 8 says when a silent one counts at `going_back`). |

**Deadlines**: a question's answer 10 seconds at the shell, 8 at the hub for the second; a turn at `asked` 2 minutes; a `no` as
`retryAfterSec` says; a word or a `wayBackAsk` not acknowledged, every 15 seconds; the socket's ask, none.

**Examples**:

```
Ask     {"step":"ask","version":"1.4.0","runs":"1.4.0","seq":81,"back":{"id":"5f0c…","by":"person","to":"1.3.9"}}
        {"answer":"yes","turn":"a1b2…","version":"1.4.0","serverTime":"…"}
Second  {"step":"confirm","version":"1.4.0","turn":"a1b2…","seq":82}
        {"answer":"yes","turn":"a1b2…","version":"1.4.0","notMade":true,"serverTime":"…"}
X       {"appVersion":"1.3.9","seq":83,"wayBackTo":null,"turn":{"step":"started","turn":"a1b2…","version":"1.3.9"}}
        {"ok":true,…,"turn":{"step":"started","turn":"a1b2…","ack":true,"acted":true}}
Or Y    {"appVersion":"1.4.0","seq":83,"wayBackTo":"1.3.9","turn":{"step":"back_not_made","turn":"a1b2…","version":"1.4.0","reason":"…"}}
        {"ok":true,…,"turn":{"step":"back_not_made","turn":"a1b2…","ack":true,"acted":true}}
Admin   socket {"type":"desktop:go-back","id":"77aa…","from":"1.4.0"}
        {"appVersion":"1.4.0","seq":90,"wayBackTo":"1.3.9","wayBackAsk":{"id":"77aa…","answer":"taken"}}
        {"ok":true,…,"wayBackAsk":"received","wayBackAskId":"77aa…"}
        socket {"type":"desktop:go-back-withdrawn","id":"77aa…"}
        {"appVersion":"1.4.0","seq":91,"wayBackTo":"1.3.9","wayBackAsk":{"id":"77aa…","answer":"withdrawn"}}
Alone   {"appVersion":"1.3.9","seq":95,"turn":{"step":"verdict","turn":"a1b2…","version":"1.4.0","verdict":"back","reason":"back_person"}}
```

## 4. The holder's words

They go on the report, `PUT /api/desktop/v1/self`, field `turn`:

```json
{ "turn": { "step": "installing", "turn": "<turn name>", "version": "1.2.3" } }
```

| `step` | Fields | Said when |
|---|---|---|
| `installing` | `turn`, `version` | After the yes, before the installer. |
| `started` | `turn`, `version` (the version it runs), `backTo`? | By the new version at its start; or, after a way back, by the version it went back to. |
| `verdict` | `turn`, `version`, `verdict` (`passed` \| `failed` \| `back`), `reason`? (≤ 64), `printerAnswered`?, `backTo`? | After its check under the new version; `back` once it has gone back by itself. |
| `give_back` | `turn` | It will not install now (it installed nothing), or a way back was called off (section 3). |
| `back_not_made` | `turn`, `version` (the one it runs still), `reason`? (<= 40) | No installer of the way back it had its yes for runs, and none will. Only to a hub whose yes said `notMade` (section 3, "A way back that is asked"). |

The answer's `turn` field: `{ "step", "turn", "ack": true|false, "acted": true|false }`.

- **`installing` is acknowledged (`ack: true`) only to the holder of the turn it names**, at `confirmed` with its yes
  sealed (or at `asked` at its start), while that turn is not taken back. **Start the installer only on `ack: true`,
  and keep on disk that `installing` was acknowledged before it starts** (section 6 reads it). With `ack: false`, or no
  acknowledgement within 50 seconds, install nothing, carry commands again, give the turn back and ask again.
- **`installing` is said once per turn, by the shell that heard its yes, in that run** (#1434 mend 1). Never for a turn
  the shell was told by `own_turn`, and never after a restart: section 6 says the word for those. Said again at
  `installing` (its answer lost on the way) it is answered `ack: true, acted: false`, and nothing is renewed: the time
  of the install, from which the gate and the silence count, stays. A way back says no `installing`: its yes is its
  start.
- **Every case of `ack: false`**, all with `acted: false`:
  - `installing` that names no turn the hub keeps, another till's turn, or a legacy hold;
  - `installing` of a version the turn does not have, or of a turn taken back (2 minutes without a word, read by the
    clock of the write);
  - `installing` while the turn is at `confirmed` not sealed, at `asked` not asked at its start, or at `started`,
    `failed` or `going_back`;
  - `installing` of a version whose rollout was stopped after the yes (#1507), on the cloud and on an org's own server:
    the turn ends with this answer, and the tills that wait are told. The shell does as at every `ack: false`: no
    installer, and its `give_back` (`ack: true, acted: false`), which ends the hub's refusal of a sealed yes (#1540). Its next ask is answered `stopped`. An `installing` acknowledged before the stop stays so: said again it is
    `ack: true, acted: false`, and an install that may be running is never told to stop;
  - any word, `installing` or another, when the record changed under every try (4), or on a server that is not the
    org's home (`home_elsewhere`): say it again on the next report.
  A report answered without a `turn` field (a 503 `report_not_kept`, or any answer but 200) did not acknowledge its
  word either.
- Every other word is acknowledged. `acted: false` means it was of an earlier turn, or of a version the turn has left,
  or of a step it does not act on (below), and nothing was done with it (row 90). A verdict of an earlier turn is still
  kept under the version it names.
- **The shell's own refusal.** (Before it, while the second question is asked, the shell refuses nothing: section 3.) From the built wait for a command in flight right before its installer (an install, or
  a way back after the hub's yes at its second question), the shell refuses every new command for its devices and
  answers the hub that the till is updating (section 8), until the word that ends it is DECIDED by section 6's table
  (`started` under the version it installed or went back to, `give_back` of an install called off, `verdict: back`),
  which it is only once no installer of that turn runs or can still start. **It opens its printer first and says the word
  after** (#1540), never waiting for the answer: a word heard whose answer was lost would leave the hub selling on a
  printer still shut. The printer opens before the word is on disk too: a slow disk holds up the word, never a
  receipt. **And with no install begun it opens by itself 105 seconds after it SENT the second question**, by the
  machine's uptime (sleep included), read at each command: at least 15 seconds before the hub's 2 minutes, which run from
  the question's arrival. From then
  it installs nothing under that yes, a late `ack: true` included. The hub refuses the same from its yes,
  of an install or of a way back: neither is enough alone. **At its start the shell restores its own refusal** from a
  kept `installing` or `going_back`, before it opens a bridge, until that turn's word is decided as section 6 says. A
  kept `confirmed`, which no installer reached, has its word at once and restores none (#1540). A kept `failed` restores none: the hub refuses nothing there, and the till sells until the way
  back's yes.
- **A kept word is said on every report (every 15 seconds) until it is acknowledged**: `started`, `give_back`, the
  verdict. Ask for the turn again only once a `give_back` is acknowledged.
- **`give_back` is said on the bridges of the till's devices too** (#1540), beside the ping, once registered: at once, then
  every 15 seconds until a report's answer acknowledges it: `{ "type": "ping", "giveBack": "<turn name>" }`. The hub
  takes it as the word on a report and answers only the ping. The link that carries receipts so says that the printer is
  open, also while the reports are lost. A field of the ping, since a hub from before it answers an unknown message with
  an error.
- **A printer answered under the version** (#1476). Once a till with a fiscal device has taken a version (its
  `installing` acknowledged), the next till with a device waits (`printer_unproven`, section 9) until a printer
  answered under that version in the shop. The hub records that it did (`printerAnswered`, and which proof:
  `printerProof`) on either of two proofs, and **a proof counts only from a till that passed** (#1476 mend 2): a
  `device_status` proof carries the next till only while its till is in the version's `passed` (a legacy hold at
  `started` run out after its till reported the version counts as a pass), whatever the record says. The hub reads it
  so at every ask, so no way of ending a turn (*Go on without it*, *End this till's turn*, `back`, `failed`, a crash)
  lets a till that did not pass carry another; the drops below only keep the record honest. While a till waits so and no
  printer's answer is awaited, the Desktops page names the till that holds it and what ends it (#1672, `printerHeld`): it
  runs the version and did not pass it (it goes back, or is revoked), it was to install it and has not reported since (it is switched on, or
  revoked), or it ran the version and does not now (*Stop*, then *Release again*).

  **What the stored `printerAnswered` means** (#1476 mend 3): a printer proof that COUNTS, never more. A
  `device_status` proof sets it only when it counts at its own write (its till in `passed`, or holding a legacy turn
  run out, whose pass that same compare-and-set writes); written at `started` it is kept with `printerAnswered: false`,
  and the write that puts that till in `passed` (its verdict `passed`, a legacy hold ended as passed or run out) sets
  it in the same write. A till skipped, ended, failed or gone back never sets it, and a drop clears both. So an API from
  before #1476, which reads the flag raw (a pod of a rolling deploy, an image rolled back), never gives a till its turn
  on a proof that counts for nobody. The hub itself still decides by the rule above at every ask (`printerProven`),
  not by the flag. The proof's write is a compare-and-set on the record (`rev`), so a pass that races it reads again.

  | Proof (`printerProof.by`) | What it is | When it is written, and when it counts |
  |---|---|---|
  | `shell` | the verdict `passed` with `printerAnswered: true` (the check after an update, B57) | always; the stronger proof: it is recorded in the place of a `device_status` one, and never written over |
  | `device_status` | a command the till's device ANSWERED, healthy, through that till's own bridge: the device's bridge registered with that till's desktop token, the command carried through the hub's counted printer and answered (a status read answered connected with no condition that stops the device, or any command the device carried out); a command refused, unanswered or timed out, a status read `connected: false` or with an error (out of paper, a fiscal memory error) is none | WRITTEN when the answer comes AFTER the till said it runs the version (its turn at `started`, a legacy hold's at `started` included, or the till in the version's `passed`), while the till is active (`status: 'active'`) and its row runs that version, on a device assigned to it, and no proof that counts is there (one of a till not in `passed` gives way). Nothing is kept from before: an answer while it installs, under the version before, or through another till's bridge proves nothing, then or later. COUNTS only while its till is in the version's `passed` (mend 2): written at `started`, it carries the next till once that till passed, and never if it is skipped, ended, fails or goes back |

  The shell says nothing new for it: a shell that says no `printerAnswered` (0.1.18 and every shell before B57) has
  its device's next answer under the version taken as the proof, at the first sale, status read or time sync after
  its `started`. The hub asks for that answer
  itself (#1526): once a till's bridge has registered and the record says the till runs the version, it reads the
  device's status (a read only, never beside a sale or another command), every 3 s for 2 minutes, then once a minute
  while a till waits for it. The tills that wait `printer_unproven` are told at once (`desktop:update`, `by: "turn"`, section 7)
  when it counts: at its write by a till that passed, or at the verdict `passed` of the till whose proof it is; and
  they ask again. A till that waits is kept with the LATEST answer it was told (mend 3): one that first waited
  `turn_held` (during another till's install) and then `printer_unproven` is kept as `printer_unproven`, so it is told
  too. A device that is off, unplugged or out of paper keeps them waiting with the words they had; *Go on
  without it* does not lift it, and a skipped till's proof does not count (section 5); a till without a device never
  waits for it. The Devices page's status read (`GET …/fiscal/device/:id/status`) is one of the commands that count:
  it goes through the counted printer too (#1476 mend 1).

  **A device's proof goes with a till that goes back** (#1476 mend 1). A `device_status` proof from a till is dropped
  when that till says `verdict: back` or `verdict: failed`, or `started` under the version it went back to, unless that
  till is in the version's `passed`; and *Release again* drops every `device_status` proof whose till is not in
  `passed`. Mend 2: the same words of an earlier turn (its turn passed on by *Go on without it* or ended by *End this
  till's turn*) drop it too, from a record where the till holds no turn and did not pass. The next till with a device
  then waits `printer_unproven` again, until a printer answers under the version on a till that passes. A `shell` proof
  is never dropped: it comes only with a `passed`. Each drop is hygiene: a proof one missed counts for nobody anyway.
- What each acts on:
  - `started` from `installing` (or a sealed `confirmed`, or `asked` at start): the refusal ends. Said from a yes kept
    but never sealed: `ack: true, acted: false`. Said again at `started` (its answer lost): `ack: true, acted: false`,
    nothing renewed (#1434 mend 3).
  - `started` at `failed` or `going_back` under a version other than the turn's: the turn that failed ends, and a
    device's proof from that till left on the record is dropped (#1476 mend 1, above). Under the turn's own version
    there: `ack: true, acted: false`. At `going_back` a report that says no word can count as this one (section 8).
  - `verdict: passed` (from `started`) ends the turn, with or without `printerAnswered`; without it the next till with
    a device waits (`printer_unproven`) until a printer answered under the version: the hub's own read of the till's
    device (#1476), "A printer answered under the version", below.
  - `verdict: failed` (from `started`): the rollout of that version stops in this shop (one stopped already keeps who,
    when and why, here and at `back`: #1488 mend 1), and the till keeps the turn at
    `failed` (#1434 mend 2): nothing is refused yet. A device's proof from that till is dropped (#1476 mend 1, above). Its way back asks its own second question when the till is free
    (section 3), whose yes refuses its printing (`going_back`) until `started` under the version it went back to.
  - `verdict: back` (from `installing`, `started`, `failed` or `going_back`): it is kept, the rollout of that version
    STOPS in this shop, and the turn ENDS at once (its printing is refused no more). A device's proof from that till is
    dropped (#1476 mend 1, above).
  - `give_back` (from `asked`, `confirmed` or `installing`, or an own legacy hold): the turn ends, and the refusal with
    it. At `started`, `failed` or `going_back`: `ack: true, acted: false`.

### A crash loop is a verdict (#1488)

A version that crash-loops may never get as far as a word of its turn. What the hub hears then is the shell's
update-recovery report (`updateRecovery` on `PUT /api/desktop/v1/self`, lgr#999), which every shell since 0.1.16 has. A
`crash_loop` is sent by the start guard, before the app starts; a `rolled_back` later, by the version put back, once it runs:

| `kind` | What the till says | What the hub does when `version` is the one offered |
|---|---|---|
| `crash_loop` | it crash-looped, and nothing on the machine put the version before back (`reason`: `no_rollback_kept`, `kept_installer_invalid`, `rollback_failed`, `managed`, `unsupported_platform`) | the rollout STOPS (`stoppedBy: failure`, `stopReason: crash_loop_no_way_back`) |
| `rolled_back` | it crash-looped, and the kept installer put the version before back | the rollout STOPS (`stopReason: crash_loop`), as at `verdict: back`; a shell from before the turn says only this |
| `no_rollback_kept` | it was installed with no way back kept; it did not crash | nothing |

- **Only the version offered now.** A crash loop of any other version stops nothing, so a late report never stops a newer
  rollout. A server that cannot say what it offers stops the record that version has, and makes none.
- **The till holds a turn or not**: the report names none, and is taken all the same.
- **The turn stays the till's**, and so does the refusal of its printing: the report does not say that no installer of
  the turn runs (section 6). They end by the till's word (`verdict: back` or `give_back` once another version runs there),
  or by an Administrator's *End this till's turn* (section 5). Only a legacy hold of its own (section 8) ends here, as
  failed; the version's report that carries a crash loop never passes the till, and a till that was in `passed` is taken out
  of it, its device's proof with it.
- **One crash loop stops a rollout once, inside one release.** The hub keeps those it heard (`crashes`, the 10 newest of
  each till), by the till and the report's `at`. **The same report said again** (the same `at`) does nothing, to a rollout
  released since (*Release again*) either; one with another `at` is another crash loop. A till's `verdict: back` and its
  report, of either `kind`, are one event, whichever comes first, only while the stop they made stands. A stopped version
  gives its till no newer turn and no hold, so none comes between them.
- **What cannot be told from news stops** (#1488 mend 1). After a release, a report of a crash loop whose `back` came
  before it, or a `back` whose report came before it, looks the same as a new crash loop: it stops the rollout again
  (and that `back` ends its turn). A second stop costs an admin one click; a crash loop taken for an old one costs the
  next till.
- **A report with no usable `at`** (absent, not a number, 0 or less, more than a day ahead of the hub's clock, or more than
  a day before the rollout's record was made) counts once per release: said again it changes nothing while the rollout is
  stopped, and it stops a released one. The last is a till with a dead clock battery (#1494): it starts at the same old
  date each time, so two crash loops could name one second.
- **A stop that stands keeps who, when and why**, under a report and under the holder's own `verdict: back` or `failed`
  too (mend 1), and under an admin's *Stop* from a page not read again (#1494). What the till did is recorded all the
  same: it is added to `failed`, and its verdict is kept.
- **Acknowledged when the rollout has it** (`updateRecovery: "received"`): not when the record changed under every try, nor
  on a server that is not the org's home. The shell says it again until it is.
- **The Desktops page** says which till is stuck on the version, why it had no way back and what a person can do: install
  the version that worked before, or a newer one with the fix, by hand on that computer.

No shell needs a change for it: 0.1.16 to 0.1.18 send all of this.

### The check after an update (FR-20.128, #1288)

What the shell found after its update, on the report (`PUT /api/desktop/v1/self`), beside the word:

```
updateCheck: {
  id: string(<=64)          // drawn once for each saying of a verdict; a changed verdict has a new id
  version: string(<=40)     // the version it is of
  from?: string(<=40)       // the version before
  turn?: string(<=64)       // the turn's name; absent when a shell from before the turn installed it (section 8)
  at: string(<=40)          // the shell's time of the verdict
  outcome: 'proven' | 'back' | 'printer_owed' | 'held'
  checks: { page, bridge, printer: { result: 'passed' | 'failed' | 'not_made', reason?: string(<=40) } }
  devices?: [{ id: string(<=64), bridge: <result+reason>, printer: <result+reason> }]   // at most 16
}
updateTrial: { version: string(<=40), since: string(<=40), turn?: string(<=64) } | null
```

- **The protocol only grows.** `verdict` keeps its three values: a hub in the field checks it by schema, and one it did
  not know would refuse the whole report. A hub from before this drops both fields. This hub refuses no report for them: a
  shape it cannot read is left unacknowledged, a `reason` it does not know is kept as text and cut at 40.
- **The reasons**: `server_away`, `server_changed`, `window_closed` (the page); `no_device`, `no_port`, `held_elsewhere`, `not_before`,
  `port_gone` (the bridge); `silent_before`, `not_asked` (no command reached it), `unanswered` (the printer). What each means:
  [the check after an update](updates-without-a-gap.md#the-check-after-an-update). The hub's own refusals of a bridge are
  not the version's fault, and say so: `registration_failed` (any other refusal of the hub's too), `org_home_elsewhere`,
  `device_taken_off`, `desktop_check_unavailable`, `token_failed`, `org_moved`. `not_asked` is also said of a bridge whose
  port did not open. `silent` is the hub's word, never the shell's: the check never came (below).
- **`outcome: back` says that a check failed and the till is to go back** (its word is `verdict: failed`). That it HAS gone
  back is still said by the word: `verdict: back`, or `started` under the version before.
- **Acknowledged** by `updateCheck: "received"` with `updateCheckId: <id>` in the answer, only once it is stored. The shell
  keeps it on disk and says it with every report until then. Not acknowledged: on an `older` report (row 93: a copy that
  came late would take the place of a later check), while the turn it names has not said `started`, when the record
  changed under every try, and on a server that is not the org's home. The same `id` said again is acknowledged and does
  nothing: a rollout an admin released since stays released.
- **Of an earlier turn** (row 90): a check that names another turn than the one the till holds, or names one while the till
  holds a turn of another version, is acknowledged and acted on in nothing. So is a later one of a turn already `proven`.
- **What each does**, in the one write that stores it (the record keeps each till's last check):

| `outcome` | With its turn, at `started` | With no turn (section 8), or after its turn was given back by `printer_owed` or `held` |
|---|---|---|
| `proven` | Nothing more: `verdict: passed` ends the turn. | The till passes, a hold it still has ends, and the tills that wait are told. A printer that `passed` its check is the `shell` proof. |
| `back` | The rollout stops (`check_page`, `check_bridge`, `check_printer`: the first that failed). `verdict: failed` moves the turn. | The rollout stops. A hold it still has becomes its turn at `failed`, `backTo` = `from`, told by `own_turn` without `legacy`, so the till goes back inside it by section 3. |
| `printer_owed` | The turn ends, and the tills that wait are told. A till with a device then waits (`printer_unproven`) while no printer is proven under the version in the shop; one without a device goes on. The hub goes on asking that till's printer (#1526). | The same. |
| `held` | The turn ends, and **the rollout holds**: no other till takes the version (`held`, section 9) until a later check of that till passes, or *Go on without it* (section 5). A yes given before it installs nothing: `held` at its second question, `ack: false` to its `installing`. | The same. |

- **`updateTrial`** is said with every report from the first one under the version until the verdict is reached, then never
  again; it has no acknowledgement. The hub reads it for one thing: a hold with no turn waits for the check, not for 5
  minutes (section 8), and one whose check never comes is no pass: **after 16 minutes the rollout holds**, as at `held`, all
  three checks `not_made`, `silent`. A version that cuts the till off from its server says its first report, or none, and never a verdict. One that names a turn, or another version than the report's, says nothing; `since` is the
  till's clock, and the hub never counts by it.
- **A hub from before this acknowledges no `updateCheck`**: the shell keeps it, and goes on.

## 5. Waiting, taking back, and silence

- **Taken back:** a turn at `asked` or `confirmed` with no word for 2 minutes is free again for every till, only while
  `installing` is not acknowledged. **The refusal of a sealed yes does not end with it** (#1540): the till's devices stay
  refused until the hub hears that its printer is open: its `give_back` (on a report or a bridge) or another word naming
  that turn, or its next first question (a shell that asks keeps no turn; not a copy sent before that yes, section 2, check 5). A
  manifest asked for without `turn=1` counts as that question: a shell from before the turn keeps none. Once another till takes the turn, the refusal
  is kept as after *Go on without it*, marked `takenBack`, and *Release the devices of …*, a revoked till or a device
  moved off it end it too (inside the 2 minutes these two end the turn, whose `installing` is then not acknowledged). A
  sealed yes ended by a second question said twice keeps its refusal so too. It is of the till's devices alone: a sale that prints on none of them (a shop that sells
  without a printer), and a till with no device on its shell, are served after the 2 minutes. A yes not sealed was never
  said, and refuses its 2 minutes and no longer.
- **A turn that installed nothing asks for no proof** (#1541). The next till with a device waits `printer_unproven` only
  after one that may have installed the version. The record keeps each till with a device whose `installing` was
  acknowledged (`deviceTook`); its `give_back` takes it off, also after its turn was ended, and its `started` or verdict
  keeps it for good. Neither said and the turn over (ended by an admin, gone on without), it counts unless its row says
  that nothing was installed: revoked, or heard from more than 15 minutes after its `installing`, and never on the
  version. Heard from is by its report: a shell connects before it says what it runs, so while its newest connection has
  brought no report yet, the row still names the version before, and the till counts (#1672). A record from before the list counts a till with a device that passed, failed, was gone on without, said a
  verdict or runs the version: a rollout stuck before the update frees itself.
- **Go on without it** (the Desktops page; not the shell's): only for a silent holder: at `installing` 15 minutes from
  its install, at `failed` 15 minutes from its verdict `failed`, at `going_back` 15 minutes from its way back's yes
  (the latest time it was told it, #1434 mend 4),
  and in these only while it was not heard from (report, heartbeat, socket) within 90 seconds on the version it
  installs from (at `failed` and `going_back`, the turn's version); at `started` 15 minutes from it; or a first till
  that has not gone. The turn passes on: its words are words of an earlier turn from then (`installing` `ack: false`,
  every other word `ack: true, acted: false`). If its printing was refused, its devices STAY refused until the till
  says `started`, `give_back` or a verdict naming that turn (`acted: false`), or an admin releases its devices, revokes
  the till or moves a device off it (that device only). Meanwhile the till gets no new turn: its ask and its second
  question are answered `turn_ended` naming that turn (#1434 mend 4; a word of a later turn no longer frees it, since
  no later turn is given). It lifts no `printer_unproven` (#1476 mend 2): a device's proof of the till it skipped
  counts for no other till, since that till is not in `passed` (section 4, "A printer answered under the version").
  It is also the way on from a till whose check came to nothing (`held`, FR-20.128) or never came (`silent`), which holds no
  turn: at once, no silence asked for, and for every such till of the rollout together. That till keeps the version, and a
  later check of it still counts. **Here it does lift `printer_unproven`**: the till gone on without counts no more as one with
  a device that took the version, though it says `held` or `printer_owed` again, so the next till with a device gets its turn as
  the first one of the version does, and the one after that waits for its printer. A till that takes the version again under a
  later turn counts as any other.
- **End this till's turn** (the Desktops page, #1434 mend 2; an Administrator's only): for a till whose turn has had no
  word for 15 minutes, heard from or not. A way back's second question asked again and answered `yes` again at a
  sealed `going_back` counts as a word (#1434 mend 5): the 15 minutes run from the latest yes the till was told, and an
  End read before that yes is refused (`turn_changed`). Its shell may be one that cannot know whether its installer still runs, and
  so says nothing (section 6), while a till heard from is never silent for *Go on without it*. Its dialog says that the
  till may still be installing and asks why; the audit log keeps who and why. The turn passes on, and the tills that
  wait are told (`desktop:update`, `by: "turn"`). **Its devices stay refused** (#1434 mend 3), as after *Go on without
  it*, if its printing was refused (at `installing` or `going_back`): the till may still be installing.
  They print again as above: its word naming that turn (`acted: false`), or the admin's "Release the devices of …"
  after a look at the till. Until then the till gets no new turn (`turn_ended`, #1434 mend 4). Its words are words of
  an earlier turn from then, as above. It lifts no `printer_unproven` either (#1476 mend 2): the till whose turn ended
  did not pass, so its device's proof counts for no other till.
- **Stop** (the Desktops page; not the shell's): no till takes the version in this shop until *Release again*, or until a
  newer version is offered. A till whose `installing` was acknowledged keeps the turn to its end; one that has its yes and
  has not said `installing` yet installs nothing (`stopped` at its second question; `ack: false` to its `installing`,
  section 4, #1507). Of the version offered, *Stop* needs no record and makes it (#1506). So on the cloud, where a till
  that installs under `no_turn` or from its manifest makes none (only an ask at the shell's start does, which no shell
  makes yet), the page shows a card of the version offered before anything failed, as long as an active till does not run
  it, or a newer one, yet; showing it writes nothing. With no version offered, or every active till on it, there is nothing to stop and no such card; once
  there is a record its card stays, whatever the tills run. A stop on the cloud reaches no till past its `no_turn` or its
  manifest: with no turn held, that install is under way.
- **Release again** (the same page): the version may be taken again, and the tills that failed it may ask again. It
  carries the record's `rev` as the page read it (#1494) and wins only on that: a crash loop recorded since, under the stop
  that stood, is never cleared unread. Another `rev` is refused (409 `rollout_changed`) and the page reads the rollout
  again; none, from a page open since before #1494, is refused too (409 `rollout_page_outdated`), with the words to reload.
  **The order begins afresh** (PROTOCOL CHANGED in #1672): ONE other till with a device may take the version as the first
  did, its way back kept (`way_back_needed` otherwise, also where tills without a device passed already), and every other
  one waits for its turn, then for its printer (`printer_unproven`). If it goes back too, the version is stopped again. So a till
  that took the version before the press holds the others only while it may still run it: it reports the version, or it
  began to install and was not heard from since. Pressed while a till holds its turn, or pressed twice, it lets nobody go
  beside that one. A till no longer active holds nobody then. A device's proof of a till that went back still counts for
  nobody (section 4). A first till named that failed is the first no more. The till that went back may ask again; its
  shell does not by itself (it refuses the version it left until a newer one, or until somebody installs it by hand). Before, every
  other till with a device waited for good. A shell from before the turn may be that first till. It never says `installing`, so its
  hold (section 8) counts as an install begun, at the latest at the hold's end: over with no report of the version, the others wait
  until the till is heard from after that end on another version, or is revoked. A till below the oldest version accepted that went
  back is waited for no more (`below_min_first`), before the press too. A till told `way_back_needed` waits as any other: it is told
  when the turn is free, and the page names it. A rollout released by a hub from before this waits until it is stopped and released again.
- **A kept word is said until it is acknowledged, however old it is** (#1540): the hub refuses the till's devices until it
  hears that word, so a till that was off from Saturday to Monday says it at its first report. A shell from before that
  gives a word up after a day by the clock; its till then prints again at its next first question, or once an
  Administrator releases its devices.

## 6. At the shell's start, and on `own_turn`: one rule

The shell keeps the name and version of the turn it confirmed (section 3) before it says `installing`, and the step it
has reached (`confirmed`; `installing` once acknowledged, kept before the installer starts; `started`; `failed` once
its verdict `failed` is said; `going_back` once its way back's yes is heard, kept before the way back starts), across a
restart, until the turn's last word is acknowledged. At its start, with a kept name, it says that turn's word before it
asks for any turn. If it lost the name anyway (its install aborted and its memory with it, a disk restored), its next
ask is answered `own_turn` with the name, the version, the step (and `backTo` at `failed` and `going_back`). The two
cases follow ONE rule: by the step (the kept one, or `own_turn`'s) and by the version the shell runs now, it says,
naming that `turn`, on its next report:

| Step | It runs the turn's `version` | It runs another version |
|---|---|---|
| `asked` (a kept name only, #1540: its second question was put off, or got no answer) | `give_back` | `give_back`: nothing was installed under it, whatever the hub answered |
| `confirmed` (a kept name only: the hub answers no `own_turn` at `confirmed`, an ask ends it) | `started` with `version`, then its check and its verdict, as at `installing` | `give_back`: no installer of that turn was started (it starts one only after keeping that `installing` was acknowledged) |
| `installing` | **Only once it knows that no installer of that turn runs or can still start** (below; the installer starts the new version before it exits): `started` with `version`, then its check and its verdict (`passed`, `failed` or `back`). Before it knows: nothing (#1434 mend 3) | **Only once it knows that no installer of that turn runs or can still start** (below): `give_back` when the turn's version never ran here (row 42: the installer did not take, or never ran; the turn passes on, and the till asks again later); `verdict: back` when it ran and the shell went back by itself. Before it knows: nothing. |
| `started` | its check, then `verdict: passed` or `failed` | `verdict: back` (it went back by itself), **only once it knows that no installer of a way back runs or can still start**; before it knows: nothing |
| `failed` | its way back: the second question when the till is free (section 3), then, on its yes, the way back and `started` with the version it went back to | `started` with the version it runs, once it knows that no installer of a way back runs or can still start (one it began with no hub's yes: a crash loop's at its start) |
| `going_back` | First it knows that no earlier installer of the way back runs or can still start (below); before it knows: nothing. Then it asks the way back's second question again (section 3): on `yes` (the turn still its own, its seal standing) it goes back (the same rule of the installer), then `started` with the version it went back to; on `turn_ended` or `stale`, or when its ask no longer answers `own_turn` for that turn, it does NOT go back ("A kept turn the hub has ended", below) (#1434 mend 3) | `started` with the version it runs, once it knows that no installer of the way back runs or can still start |
| any, with `legacy: true` (`own_turn` only: a hold of its own, taken by a shell from before the turn) | (never: an ask whose `runs` is the hold's version ends it) | `give_back`, once it knows that no installer of that version runs or can still start |

Then it asks again once the word is acknowledged (`retryAfterSec` is 0). Never `installing` for such a turn (section 4).

**No installer of that turn runs or can still start.** The hub trusts the word: a `give_back`, a `verdict: back` or a
`started` that ends a way back ends the turn and the refusal of the till's printing at once, and the next till may be
given the turn. So the shell says one only when it KNOWS that no installer of that turn (or of its way back) runs now,
nor can start later. How it knows:

- **The shell starts every installer itself** (an install's and a way back's): it SPAWNS the installer's process, never
  through an updater or a launcher that exits without telling it the installer's process id. Right after the spawn it
  writes that process id and the process's start time to disk, and it has dropped every install of that turn it had
  queued before it spawns, so nothing of its own can start one later.
- **The installer has ended** when the process it kept by id and start time is gone (an id alone may be reused), or it
  holds a lock that the installer takes for its whole run (while the shell holds it, none runs and none can start).
- **Between the kept acknowledgement and the kept process id** (it stopped, or the machine did, after the
  acknowledgement was kept and before the id was), there is no process to follow (#1434 mend 3). The installer counts
  as ended when the machine booted since the acknowledgement was kept (by the system's own boot time), or when the
  shell finds no process running from the installer's path (the file it keeps for that turn) nor from the app's
  uninstaller path (its `uninstall.exe` on Windows). That is all it looks for: a process re-launched from elsewhere (an
  NSIS uninstaller may re-launch itself from a copy under the temporary folder) is NOT found by its parent once that
  parent has exited, nor by either path. When it cannot read the processes' paths, the case counts as not known: it
  says nothing, and the way out is an Administrator's *End this till's turn* (section 5).

By platform:

- **Windows** (the per-user NSIS installer, which the shell spawns as a process of its own and exits for; the installer
  closes a running shell, installs, and starts the app again): the installer's process, read by its id and start time,
  and the processes it started, have ended; or a lock the installer holds for its run is free and held by the shell. A
  shell the installer started again may run before that process has exited, and a person may start the old shell while
  the installer still runs: it looks every time.
- **macOS** (the app replaced in place by the shell's own process, which then starts again): the process that
  installed is the shell of before; it has ended, read by its id and start time, so nothing of it runs.
- **Linux** (no manifest is offered today): a package installed by the system's package manager holds that manager's
  lock while it runs, and the shell holds the same lock or sees the manager's process end; an image replaced in place
  by the shell's own process is as on macOS.

**Otherwise it says NOTHING of that turn**, and asks again at its next report (15 seconds), looking again each time.
Meanwhile the hub answers `own_turn` at every ask and keeps the till's printing refused and the gate of the server's own
update held, since it is never told the turn is over. Once an Administrator ends that turn, or it is gone on without,
while its printing was refused, the ask is answered `turn_ended` naming it instead (#1434 mend 4): the hub keeps the
refusal and gives no new turn, and the shell goes on looking, as "A kept turn the hub has ended" says. On Windows the
installer closes the shell it replaces, so an installer that hangs leaves the till silent: once it has not been heard
from for 90 seconds, 15 minutes from its install *Go on without it* opens (section 5), and the till's devices stay
refused until its word naming that turn or an admin releases them. A shell that runs meanwhile (the one the installer started
again, or one a person started) is heard, so *Go on without it* waits: for that till an Administrator has *End this
till's turn* once its turn has had no word for 15 minutes (section 5), after a look at the till.

**A kept turn the hub has ended** (#1434 mend 3, mend 4). The hub may end a turn the shell keeps without the shell's
word: an Administrator's *End this till's turn*, or *Go on without it* (section 5). The shell learns it when the hub
answers `turn_ended` naming that turn (to an ask or a second question: the turn was ended while it refused the till's
printing), or `stale` to that turn's second question, or when its ask no longer answers `own_turn` for that turn (any
other answer). An ended turn is not replaced by a new one (#1434 mend 4). The shell:

- **KEEPS the ended turn on disk**: its name, its version, the step it had reached and its installer's identity (the
  process id and start time, or the lock, above), across a restart. It never installs nor goes back under it, and never
  says `installing` for it. It never installs or goes back without a turn, but for a person's way back alone (section 3);
- **asks no new turn while it holds one**: a `turn_ended` to an ask it made anyway changes nothing;
- **once it knows that no installer of that turn runs or can still start** (above), says the word the table above gives
  for its kept step and the version it runs, naming that turn (`started`, `give_back` or `verdict: back`; at a kept
  `confirmed`, which no installer reached, at once). The hub answers it `ack: true, acted: false`, and that
  word frees the hub's refusal of the till's devices. Its own refusal ended as it decided that word (section 4, #1540);
  acknowledged, it drops the kept turn, and may ask again. Until it knows, it says nothing, keeps refusing, and looks again at each report.
- **A shell that lost its disk state** (its kept turn, its step and its installer's identity) learns the turn's name
  and version from `turn_ended` (its `turn` and `version`; #1434 mend 5). It keeps them on disk at once, as above, and
  then, **only once it knows that no installer of that turn runs or can still start** (above: with no kept process id,
  by the window's rule, a boot since or no process from the installer's or the uninstaller's path; when it cannot
  tell, nothing, and the way out is the admin's release), says, naming that turn: `started` with that `version` when
  it runs the turn's version, `give_back` when it runs another. Never `installing`, and never a way back under it.

The hub's refusal of the till's devices, kept if the turn was ended while it refused (section 5), ends only by a word
naming that turn (acknowledged, `acted: false`), or by the admin's "Release the devices of …" (or the till revoked, or
a device moved off it: that device only). No word of a later turn frees it: while it is kept the till gets no turn
(`turn_ended`).

**The ways back**: the start guard's after a crash loop (it asks no question: `verdict: back`, or `started` under the version
before); the one after a verdict `failed`, through its second question; and the one that is asked (section 3).

## 7. The hub's notice: `desktop:update`

On the shell's socket: `{ "type": "desktop:update", "by": "admin" | "turn" }`.

- `admin`: an admin's *Update now* or *Update all*: check now and install even where automatic updates are off, still
  asking for the turn and waiting for it.
- On the same socket, an administrator's ask to go back, `desktop:go-back`, and its end, `desktop:go-back-withdrawn` (section 3, "A way back that is asked").
- `turn`: the turn is free. A till that waits for its turn (or holds an admin's request it could not take yet) asks
  again at once; any other does nothing.
- No `by` (a hub from before #1416's mend 2): take it as `admin`.

It is said at once on the socket that holds the till, and at its next heartbeat or connection on another pod (within 2
minutes); a turn's notice never replaces an admin's request still being delivered.

## 8. A shell from before the turn, and the report

- **Without `turn=1`** the manifest request gets the turn when it is free, and 204 while another till holds it. It is
  held 20 minutes at most from its last request answered with the version. Once the till reports that version, the turn is at
  `started`, and ends by that version's own check, an `updateCheck` that names no turn (section 4; FR-20.128). While the
  till says that this check is under way (`updateTrial`, on any report under the version), it is held for it, 16 minutes at
  most from the first report under the version, by the hub's clock; its ask that says it runs the version ends nothing meanwhile.
  Without a check by then the hold ends and the rollout holds (`silent`, section 4): never a pass. Of a
  till that never says so, it ends 5 minutes after that report, as a pass. Until FR-20.128 a
  report with `seq` ended it at once, so another till could take a version whose check then failed. A stopped rollout, and one that holds
  (`held`), answers the manifest 204 too, and so does a printer not proven yet, to a till with a device (`printer_unproven`,
  #1672): it is told as the others are when that printer answers.
- **A way back to a shell that says no word of its turn** (FR-20.128): one from before the turn, or one that lost the turn's
  name. At `going_back`, its yes sealed, the holder's report of a version other than the turn's counts as its `started` under that
  version: the refusal ends, and the turn with it. Only a report made after that yes: by its `seq` against the yes's question's, or, with no
  `seq`, by its `clientTime` against the report kept before it. ⚠ A report with `seq` is of a shell of the turn, which says nothing while
  the way back's installer may still run and keeps its printer shut meanwhile (section 6): it counts only once its reports have
  said no word for 2 minutes. Such a shell says its `started` as before, and never relies on this. At `installing`,
  `started` and `failed` no such report ends anything. Once an Administrator has ended the turn, only their release frees the devices.
- **On the cloud** (#1501) that manifest gives no turn and waits for none: it is answered with the version, or 204 while
  the version's rollout is stopped in the org, or while the org is not written there (`home_elsewhere`, section 2). That shell reads 204 as "no update offered" and asks again at its next
  check (every 4 hours, at its start, or an admin's *Update now*). When the record cannot be read within 3 seconds, or at
  all, it is answered 503 (`busy`): a failed check to that shell, which installs nothing, sells on, and tries
  again (in 15 minutes where the install was promised before, else at its next check).
- **A till with a kept ended-turn refusal** (a turn of its own the hub ended while it refused its printing: End, or *Go
  on without it*, section 5) that asks such a manifest, a shell from before the turn running on it now (one installed
  by hand, say), gets 204 (withheld) as long as that refusal is kept (#1434 mend 4). That shell cannot name the turn,
  so nothing it says frees it: its devices stay refused until an admin releases them ("Release the devices of …",
  after a look at the till), or the till is revoked or a device moved off it (#1434 mend 5).
- **`seq`** on a report (the shell's report counter) says the version is a shell of the turn.
- **`updateWait`** on every report: `{ "version", "since", "busySecs"? }`; `busySecs` (#1526; a shell from before it says
  none) is for how many seconds more the till's last fiscal command keeps it in use, which the hub keeps as
  `busyUntil` by its own clock, and the shell reports again when it begins, ends or moves by a
  minute. `since` is since when a fetched version waits for a free moment. Or
  `null` when nothing waits. The Desktops page marks a till after a day, and gives the advice after three. `startInstall: true`
  (FR-20.131) beside them: that version is kept and the till's next start installs it. On the cloud such a till is said to wait for a
  restart, from its first report; only a till that says it is ever advised to restart.
- **When a till reports** (#1740): as its presence socket authenticates; at once, and every 15 seconds until it is acknowledged, for a
  word, a verdict or an answer to an administrator; and once, within seconds and with no new connection, when what its last report said
  is no longer so: the window, `updateWait` (it begins, names another version, gets `startInstall`, or ends), `busySecs` as above, and
  `wayBackTo`. A report that failed goes again after 30 seconds while the socket is up, and with the next connection else. While they go on
  failing each waits as long again as they have failed, 5 minutes at most, and a new connection begins at 30 seconds (#1745). While a turn
  is in hand only the window and `busySecs` bring one: `installing` says itself that nothing waits, and a version that did not install
  after all is said again once the turn is out of hand. Of what the hub has, nothing is sent by a timer. The hub writes all that the latest
  report says in one write with its number, so an older one that comes or stalls takes nothing back.
- **A command the bridge refuses while updating:** `{ "type": "fiscal:response:error", "commandId", "error":
  "till_updating" }`. The hub reads `error` as text only, and says this one in words, as the till's update, with no advice
  about the printer's line (#1540).

## 9. The codes

**Refusals of the first question** (`reason`): `not_offered`, `stopped`, `held` (a till's check after its update came to nothing, or never came,
and nobody has gone on without it: FR-20.128; the cloud says it as `stopped` outside a shell's start), `passed` (this till passed this version),
`turn_held` (+`holder`: another till holds a turn, of this version or another), `first_till`, `below_min_first`,
`way_back_needed`, `printer_unproven` (a till with a device, after another took the version, until a printer answered
under it on a till that passed it: a device's proof counts only while its till is in `passed`, so one from a till
skipped, ended, failed or gone back holds it still, dropped or not: section 4, "A printer answered under the version";
#1476 and its mends 1 and 2), `server_on_trial`, `sells` (+`why`), `cloud_at_start`, `home_elsewhere`, `busy`
(out of tries, 10), `runs_version`, `own_turn` (+`turn`, `version`, `step`, `legacy`?, `backTo`? at `failed` and
`going_back`; 0), `turn_ended` (+`turn`, `version`: a turn of its own the hub ended while it refused; #1434 mend 4); `back_not_due` and `back_below_min` (a way back that is asked, section 3); on
the cloud, `no_turn` (an answer of its own, not a refusal), and since #1501 `stopped` and `busy` (10), since #1287's mends
`home_elsewhere` too, at any ask, not only
at the shell's start.

**Refusals of the second question:** `turn_ended` (+`turn`, `version`; before anything of the named turn is read, #1434
mend 4), `stale`, `taken_back`, `stopped`, `held`, `sells`, `server_on_trial`, `receipt_open`, `busy` (0 or 10),
`home_elsewhere`. At a way back's (a turn at `failed`) neither `taken_back`, `stopped` nor `held`, and none
ends the turn.

**`retryAfterSec`:** 60 for every refusal but `busy` (10, or 0 where the till's devices may stay refused until it asks:
the deadline once the turn was read, a yes kept late, a kept yes met, or any `busy` whose end of the turn may not have
landed, #1434), `own_turn` (0; a shell that cannot say its word yet asks again at its next report, section 6) and
`turn_ended` (10, as `busy` after which asking again frees nothing: only that turn's word does; #1434 mend 4).

**Printing refused** while a till holds its turn (from its yes until `started`, and from its way back's yes until
`started` under the version it went back to; never at `failed`), and for a till gone on without, or whose turn an
Administrator ended (#1434 mend 3), while it was refused, until its word naming that turn or its release (#1434 mend 4:
no new turn meanwhile, `turn_ended`): `409 { "code": "till_updating", "waits" }` at the doors, `waits: true` once the
turn's last word is more than 2 minutes old, at `installing` and `going_back` too, or the turn was ended (#1540): the cashier then reads that the till waits for its update to be ended
and that an administrator can release its devices on the Desktops page, not "try again in a minute" for ever; at the device, a refused print in
our own words. A device turn that cannot read the record within 10 seconds prints nothing either (#1434): the device is
reported busy (`device_busy`) in our own words.

**The Desktops page** (not the shell's): *Go on without it* answers `409` `holder_not_silent`, `turn_changed` or
`nothing_to_skip`; "Release the devices of …" answers `409 nothing_refused`, and 404 for a till not of the org;
"End this till's turn" (`POST …/desktops/rollout/tills/:desktopId/end-turn`, `{ "reason" }`, #1434 mend 2) answers 403
to anyone but an Administrator, `409` `turn_not_quiet` (a word of the turn within 15 minutes), `no_turn_held` or
`turn_changed`, 404 for a till not of the org, and 422 without a reason; it keeps a refused till's devices refused
(#1434 mend 3), and that till gets no new turn until its word naming the ended turn or "Release the devices of …"
(#1434 mend 4). A move of a fiscal device onto a till in its turn: `409 till_updating`, and nothing of that request is
written (#1434); not at `failed`, where nothing is refused and the way back's second question reads the till's devices
again (#1434 mend 3).

## The waits, in one place

| Wait | Length | Whose |
|---|---|---|
| The shell's wait for an answer to a question | 10 s | the shell |
| A first question asked again after no answer | 10 s | the shell |
| The hub's answer to the second question, from its arrival | 8 s | the hub |
| The yes's own budget, from its first device's part | 7 s | the hub |
| A turn at `asked` or `confirmed` taken back without a word | 2 min | the hub |
| The acknowledgement of `installing`, else no install | 50 s | the shell |
| At the shell's start (FR-20.131): the first question, its credential in it; then the acknowledgement of `installing` | 2 s, 2 s | the shell |
| At the shell's start: the proof of the kept installer, before anything is asked | 10 s at most | the shell |
| At the shell's start: all of it, its writes to the disk and the installer's own start with them; then what is written before the till opens | 20 s, 2 s | the shell |
| A shell opened again beside the installer that its last start began: the wait for that installer | 2 min from its start | the shell |
| A version that could not be fetched and kept while the till works: fetched again | 15 min, 1 h, then every 4 h | the shell |
| An ask answered `cloud_at_start`: asked again | 4 h | the shell |
| A kept word said again (`give_back` on the bridges too, #1540) | every 15 s | the shell |
| With no install begun, the printer opened by itself, from its second question sent (#1540) | 105 s, by the uptime | the shell |
| An ask older than a yes, by its `seq`, ends nothing (#1540) | 2 min from that yes | the hub |
| A `back_not_made` numbered below its yes and older than this by the till's clock is no late copy: that clock was set back (#1724) | 24 h | the hub |
| A sealed yes's refusal, after its turn is taken back (#1540) | until the till is heard | the hub |
| A refusal's `retryAfterSec` | 60 s | the hub's answer |
| `busy` | 10 s, or 0 | the hub's answer |
| `own_turn` | 0 | the hub's answer |
| `turn_ended` | 10 s (its word frees it, not the ask) | the hub's answer |
| An `own_turn` whose word the shell cannot say yet: asked again | at its next report, 15 s | the shell |
| A way back's second question that got a `no`: asked again | when the till is next free, not before `retryAfterSec` | the shell |
| The device's turn's read of the record, else nothing prints | 10 s | the hub |
| Silent holder: from its install, its verdict `failed`, its way back's yes (the latest told, #1434 mend 4), or its `started` | 15 min | the hub |
| Heard from (on the version it installs from) | 90 s | the hub |
| "End this till's turn" offered: no word of the turn (a way back's `yes` said again is a word, #1434 mend 5) | 15 min | the hub (the Desktops page) |
| A legacy hold from its last manifest | 20 min | the hub |
| A legacy turn after its first report of the version, no `updateTrial` said | 5 min | the hub |
| The same, once `updateTrial` said that the check is under way (FR-20.128) | until the check; after 16 min without one the rollout holds | the hub |
| A way back's turn, from the first report of another version with `seq` and no word (FR-20.128); at once without `seq` | 2 min | the hub |
| A device's answer looked at for the printer's proof, per till and device (#1476; a receipt is a dozen commands) | at most every 30 s | the hub |

## Known limits

- **A way back not made, said by a till whose report counter and clock are both wrong** (#1724): the file with the counter lost or an
  earlier one back, and the clock behind by more than the time since the yes and less than a day (set back, or always behind with no
  skew kept). Its `back_not_made` reads as a late copy, and the hub goes on refusing the till's printer. The way out: *Go back* pressed
  at that till again. Or an administrator: *End this till's turn* (after 15 min without a word) and then the release of its devices;
  ⚠ the End alone does not free the printer.
- **Two late messages at once can still let a till print before its way back** (#1724): the kept skew is itself late (a held-up report
  taken as the newest, or a heartbeat 10 s late), or an earlier second question comes late, and then a late `back_not_made`. No second
  till takes the version by it.
- **An open receipt known only to another process of the cloud** (FR-20.131). At a start no bridge is open, so no process holds the
  till's device, and the process that is asked answers by its own count. A receipt that the other process saw cut off is not seen,
  unless a page's word says that its sale or storno is in hand (90 seconds). The install closes no port on it: it is left
  open on the device by the restart, as it would be with no install. A master runs one process.
- **At a start nothing is known to have worked "minutes before"** (FR-20.131): the version installed there is held against no
  snapshot, so a bridge that does not come up is `held`, never `failed`. The rollout holds and the shell offers "Go back"; the till does
  not go back by itself.
- **An installer that hangs** (FR-20.131, #1752) keeps the till shut for 2 minutes. If then the keeper can neither end it nor start a till, it
  says so and tries on. What helps where nothing else does: restart the computer and install again (a torn file is not put right by a
  restart, which ends the keeper too). An installer a person started by hand has no keeper.
- **A till that misses every start gets no update while new versions come faster than three starts** (FR-20.131): the starts
  that missed are counted for one version, and a newer one begins the count afresh. The third start on one version ends it.
- **A till whose shell is never heard again after its yes stays refused on its devices** (#1540) until an admin releases
  them, revokes it or moves the device: nothing says whether its printer is open. A shell from before #1540 waits for the
  answer to its word on a report, and says it nowhere else: a till of one, its reports lost, is refused as long as its
  shell refuses, and no longer than its printer was shut before.
- **No report ends the refusal of a sealed yes by saying nothing of a turn** (#1540). A counted report (`seq`) with no `turn`
  word, after the 2 minutes, does not say that the printer is open: a shell from before #1540 whose second question got no
  answer keeps its printer shut while it asks again, with no turn kept and so no word, and its reports go on meanwhile. So a
  till of such a shell, stopped before it asked again and with automatic updates off, stays refused until an admin releases
  it. A shell of #1540 keeps the turn at `asked` and gives it back at its start.
- **A document let through at its door is on its way to the device until its request ends** (#1545): the process that holds
  the device gives no part of a yes meanwhile (`no` + `receipt_open`), 2 minutes at most for a request that never ends.
  Every document that owes a receipt goes through that door: a sale, a storno, a back-office sale in a session, an invoice
  in cash or on delivery, its payment, a refund. A document that reaches its print while the question is still being asked
  waits for the answer, 20 seconds at most, and then prints (#1845); the question's note on the record alone refused it before. 0.1.18 still refuses commands until it has heard that answer:
  each is asked again within the same 20 seconds, for `till_updating` is said before anything reaches the port (`bridge.rs#relay`). What stays, with more than one API process: a till's line that DROPS
  between the two. That is enough, it need not come back anywhere: the device is then held by no process, so the one that
  the second question reaches, which knows no document on its way, gives the part itself. The print is refused at the
  device's turn, and the page says that no receipt printed (a storno, a payment or a refund does not happen).
- **A hub from before #1540** frees a yes after its 2 minutes; the shell has opened by then. A `started` or a `give_back`
  frees it as before, and the shell opened first.
- **A till that recovers on the version it crash-looped on stays "stuck" on the Desktops page** (#1488), when its turn was a
  legacy hold or was ended by an admin, until it runs another version: nothing the hub receives says that the start guard
  counted a start as good (the shell's own page came up). The shell says that only as `verdict: passed` of a turn it
  holds. Its window's word, its page's word, its reports and its presence do not say it: the till's window may open at
  launch, before the shell's page, so all of them can come from a start that then dies. The card only advises, and holds
  nothing back.
- **An own legacy hold ended at an ask whose `runs` is its version tells no waiting till that the turn is free**: the
  ask answers only its asker, and the others ask again on their `retryAfterSec`.
- **The token's check on the turn's route reads only `MaxTimeMSExpired` and its deadline as `busy`**: a network error
  there is a 500, which the shell takes as no answer (section 3).
- **A cloned disk that holds the same desktop token can end the turn**: the hub knows a till by its token, so a word or
  an ask from the clone that names the turn is taken as the holder's (a `give_back` from the clone frees the turn while
  the other installs).
- **A till can sit at `failed` while it sells** (#1434 mend 3), for as long as its way back's second question is
  answered `no` (it sells, a receipt is open, the server is on its trial): the rollout of that version stays stopped in
  the shop, no other till takes a turn, and the gate of the server's own update stays held. A till that sells is heard
  from, so *Go on without it* never opens for it: only its shell's `started` under the version before or `verdict:
  back`, or an Administrator's *End this till's turn*, frees the turn.
- **In the window before the installer's process id is kept** (section 6), a process re-launched from elsewhere than
  the installer's or the app's uninstaller path (an NSIS uninstaller's copy under the temporary folder) is not seen:
  the shell may then count the installer as ended while that copy still runs.
- **A till with a kept ended-turn refusal that runs a shell from before the turn** (section 8) is withheld every
  update (204) on its manifest, and its devices stay refused, until an admin releases them: that shell cannot name the
  turn, so nothing it says frees it (#1434 mend 5).
- **The record is the home's** (class N): after an org moves home its stopped rollouts and its refusals kept for a till
  gone on without stay on the home it left. A till still registered on the home it left is held back by a rollout stopped
  there, and *Release again* is refused there, until a newer version is offered (#1501 on the cloud, as on a server).
- **A till that asks lgrai.app while its org's home is its own server is not updated** until it is pointed there or paired
  with it (section 2, check 4; it closes #1507's second point: a stop on that server was not lgrai.app's to know).
- **The printer's proof by the device needs a command after `started`** (#1476). The hub reads only what the device
  answers through its counted printer (its own read of an Eltrade after a bridge registers too, FR-20.128),
  and a till's new shell refuses every command until its `started` is acknowledged. So a device till that, after its
  `started`, prints nothing and is asked nothing (no sale, no status read from the Devices page, no time sync) keeps
  the next device till waiting `printer_unproven` until it does. And of the answers of one device on one till, one
  every 30 seconds is looked at: one that comes within 30 seconds of a look before its till's `started` waits for the
  next.
- **A till that asks while the printer's proof is written may not be told** (#1476): it asks again after its
  `retryAfterSec` (60), and is answered by the proof then. Only that race: a till already waiting, whatever it was told
  first, is kept with its latest answer and told (mend 3).
- **A device till that did not pass holds the next device till** (#1476 mend 2, as for a failed one before it): skipped
  by *Go on without it* or its turn ended by *End this till's turn*, its device's proof counts for nobody, and the next
  till with a device waits `printer_unproven` until a printer answers on a till in `passed`, or a shell says
  `printerAnswered` (B57), or that till runs another version and the rollout is released again (#1672, section 5). The
  tills without a device go on.
- **Before any *Release again*, a shell from before the turn that was given the version and is off past its 20 minutes holds
  nobody** (#1672): it may come back on the version, unproven, beside the next till that took it. Counting its hold there too would
  be a new rule for a shop whose shells are all from before the turn: no till waits for a printer there today, and one till switched
  off after its manifest would stop the shop's update until somebody went to it. After *Release again* it counts (section 5).
- **What B57 still adds to the printer's proof** (#1288): the shell's own `printerAnswered` and `updateCheck`, judged on every
  device the till carries (a shell from before FR-20.128 says neither). The hub's own status read after every registration, through the
  counted printer, is built for an Eltrade alone (FR-20.128): a Tremol, a Datecs and a Daisy get #1526's ask after an update and no
  other, until #1651 on real devices: a late answer of theirs was read as the next command's until #1664.
- **The hub's marks on a command** (`fiscal:command`; `fiscal/hub-read.ts#hubMarks`): `probe: true` = no person asked for it, so its
  silence never counts towards `back`; `prints: true` beside it = it belongs to a document (an automatic close with its Z, an owed Z
  printed once the device is back), so it is the till's use as any document's command is. No mark = a person's press. A shell that
  does not know them ignores them.
- **A check that comes after its hold of 5 minutes ran out** (FR-20.128) finds the till passed, and
  perhaps another till begun. It takes the till out of `passed`, and the rollout holds or stops; the other till finishes.
- **A check that fails after `held` or `printer_owed` gave the turn back** stops the rollout, and the till holds no turn to go
  back in: it asks one with `back`, `by: "check"` (section 3). A shell from before that stays on the version until a person acts.
- **A person's way back alone, from a version that never once reached the hub, to a shell from before the turn** (row 88) is not
  seen: that shell reports the version the hub knew it on, and says no word. Its hold ends after 20 minutes, and the next till may
  take the version.
