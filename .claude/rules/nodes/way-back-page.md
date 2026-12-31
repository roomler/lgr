---
paths:
  - "packages/server/src/way_back_page.rs"
  - "packages/server/src/helper/page_ask.rs"
  - "packages/services/src/biz/node/way-back-ask.service.ts"
  - "packages/services/src/biz/node/supervisor-status.ts"
  - "packages/services/src/biz/node/cloud-ask.service.ts"
  - "packages/web/src/modules/portal/views/settings/WayBackCard.vue"
  - "packages/web/src/modules/portal/views/settings/way-back-card.ts"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: The server's way back asked on its page

Part of [`nodes.md`](../nodes.md), the rule of its area; read its section "The way back at the server" first, whose rules all hold here.
Why each one exists: [`docs/history/nodes.md`](../../../docs/history/nodes.md).

## The way back asked on the server's status page (B48 step 1, #1279, FR-20.152)

The path: the page's yes is one record (`node_state` `wayBackAsk`) → the API says it in its status (`wayBackAsk`) → the supervisor wakes the
helper (`way_back_page.rs#wake_due`) → the helper marks it (`page_ask.rs#take`) by `back_with`, the function of `lgr-server update back`
→ the turn that follows makes it → the status file says the name among `goBack.asksTaken`, and the API ends its word.

- ⚠ **An ask ends in three ways, each written in its record** (`way-back-ask.service.ts#standing`), so that one that ended is never live again: by its
  name in `goBack.asksTaken`; by a person who takes it back (its audit entry in the same transaction); by itself after 60 minutes. Never by a
  restart of the API or the version that runs. Whatever the helper decides of it, marked or refused, it is taken (`take_ask`); a copy of one taken
  writes nothing (row 91).
- ⚠ **Its age is told by two clocks** (`endOf`): the computer's, and the time since its start (`os.uptime`). Apart by more than two minutes, or the second
  run backwards, the clock was set or the computer started again, and the ask has ended: its age is not known. Never by the clock alone.
- ⚠ **The helper takes the ask up as the last thing before its mark, under the update lock** (`page_ask.rs#stands` → the supervisor's
  `take-up-way-back` → the API's `POST /way-back/take-up`): what the run read of it is up to a minute old. A new place that saves a mark for an
  ask needs it too. A till's turn is asked about again just before it, so an ask that waits can still be taken back. Taken up, no person takes it back; no answer marks nothing. The two exclude each other in one record of the database.
- ⚠ **What came of an ask is kept with it, by its name, never by a time** (`install.rs#ask_ended_as` in `last_ask.code`: `marked`, then `not_made` or
  `returned`): the clock may be set back between, and `returned` and `back_not_made` in the state may be another way back's. A new end of a mark says it there.
- ⚠ **An ask that was taken up may have been made**: when it ends unheard of, the page says that what came of it is not known (`outcome_unknown`), never
  that nothing changed. A version from before B48 keeps `asksTaken` and drops `lastAsk`: a name with no word on any ask was made (`heard`).
- ⚠ **Once the server went back, every organization homed on it gets an audit entry** (`keepWhatCame`: who asked, from which organization, why; ruled
  2026-12-30), the system's own, since its person is another organization's. In one transaction with what came (`value.last.came`), so once; after the
  watch, or after the return by itself, and by whichever version's API reads it first. Not for a refusal or a handover that was not made. The page still names nobody to another organization.
- ⚠ **A standby says no ask** (`unified.ts`): `wayBackWord` writes the end of one, and what came of it, as it is read.
- ⚠ **What is of the moment leaves the ask standing** (`take_with` answers true: an API that fell silent, a till in its turn, a switch that is
  watched, a lock that is held), and that run looks for no update. What will not pass by itself is refused with a code
  (`install.rs#NotGoneBack`). An error with no code is of the moment: a new refusal in `back_with` or `back_over_with` needs `not_gone_back(code, …)`,
  or its ask is tried each minute for ever.
- ⚠ **Never a judgement of the page's own in the helper**: `back_with` judges, waits and marks for both doors. `BackAsked.ask` changes three things
  only: the ask's name in the mark, the run's lock (the run that asks holds it), and that no run is started.
- ⚠ **The second question has nobody to answer it** (an API that gives no answer): the page's yes is to the way back alone.
- ⚠ **`page_ask::take` stands before `keep_restart` in `turns`**: the mark it writes is what the helper's own restart is kept on for.
- ⚠ **The API's status is written by the service's own account**: `PageAsk::of` takes a name and a version only in their shape, and a person's words
  as one short line. Nothing in it chooses the version gone back to.
- ⚠ **`goBack` is read from the update state at each write of the status file**, never from the update's look (`Updates::run`), which needs the HTTPS
  client and stops with `UPDATE_AUTO=off`. It carries no person's name or words: one server holds several organizations, and `wayBackView` shows
  who asked, and why, to that person's organization alone.
- ⚠ **The audit entry is in the ask's transaction** (`insertAuditEntries`): no ask without it, and one entry for two presses.
- A new code, at the supervisor, the helper or the API, needs its words in four languages and its place in `way-back-card.ts#WHY`:
  `unit/way-back-card.test.ts` reads the codes out of the sources.

## The way back and the settle asked on lgrai.app (B48 step 2, #1279, FR-20.153)

The path: the yes on the Servers page (`ServerNode.serverAsk`, `cloud-ask.service.ts`) → `server-ask` down the interactive link (`uplink.ts#sayServerAsk`)
→ the supervisor hands it to the API (`way_back_page.rs#from_the_cloud`) → the record of the server's own page (`way-back-ask.service.ts#cloudAsk`)
→ the path above. The answer goes up as `server-ask-answer`.

- ⚠ **One record at the server for all asks**, so the ends, the taking up and the helper are the page's. Never a second source for the helper.
- ⚠ **The settle has its own word in the API's status (`settleAsk`)**, never `wayBackAsk`: a helper from before it would go back for it.
- ⚠ **The age is lgrai.app's (`ageMs`)**, and each side writes down the names that ended (`value.ended`, `serverAsk.last`): never judge a copy by its age alone.
- ⚠ **The person is words at the server** (`cloud`, the audit entry's `askedBy`), never a `userId`: the id is lgrai.app's.
- ⚠ **Whether a server knows the message is told by `health.goBack`**, never by a list of versions.
- ⚠ **A settle is judged by the helper under the update lock** (`page_ask.rs#judged`): the version, that its API serves, the count of ways back, then
  `UpdateState::settle`. Never `helper.rs#settle_with`, which refuses while a helper runs and leads to `settle_missing`.
- ⚠ **Nothing is taken from, or said to, a link with a clone alarm** (`isTrusted`; `suspended` in `uplink.rs`).
- ⚠ **An ask that was said to the server ends here as `outcome_unknown`, never as `expired`** (`overBy`): it may have been begun, its answer lost with
  the link. It is said on past its hour (`ageMs` of an hour at least, so nothing begins for it) until the server's word tells.
- ⚠ **`keepWhatCame` writes the way back's entries for one asked on lgrai.app too, and a settle's own once it was made** (`settled_now`; `heard`: a name taken
  with no word on it means "marked" of a way back alone). The ask's entry says `settleAsked`, never `settled`.
- ⚠ **The end of an ask and its opening each look at the other in the write's own filter** (`write`, `end` in `cloudAsk`): the API may judge two copies
  at once. A read before the write proves nothing; what it finds changed is judged again (`moved`).
- ⚠ **The right of the person who asked is read live before each saying** (`cloud-ask.service.ts#current`, `holdsNow`, never the minute's memory). An ask
  that was said is then kept in `serverAsk.withdrawn` and said with a taking back, before any other, until the server's word; never dropped.
- ⚠ **The server's word is what came of an ask only in the state `taken`** (`cloudAskView`): "stands, taken_up" is of the moment. `may_have_begun` where the
  server never said that it began.
- ⚠ **The health and `wentBack` are one write** (`keepHealth`), on the health it was compared with: the change is seen once. It goes with the next version.
- ⚠ **`waysBack` goes with both kinds, at each step** (frame, record, the API's word, `PageAsk`). Absent is an older side's, and is no refusal.
- ⚠ **The count holds the server's own returns from a failed update too**: whose the last one was is said beside it (`lastBack`, `install.rs` `last_back_own`),
  and lgrai.app's alarm is for a person's alone (`wentBackOf`). A new place that writes `ways_back` writes that too. Absent, the alarm is raised for both.
- ⚠ **An act of a person on lgrai.app and its audit entry are one transaction** (`takeBackServerAsk`): written one after the other, two people in the
  same moment made two entries. `recordAuditEntry` takes the `session` and answers false, never throws: the caller ends the transaction.
- ⚠ **The words for `may_have_begun` say only that the server has not said what came of it**: it may have answered "waits", and a new ask is said in its place.
- ⚠ **What `main.rs` gives `health` is held by its words** (`main_gives_the_health_…`): no test runs `main`. A change there changes that test.
- ⚠ **`way_back_page.rs#health` is the one maker of the health frame that is sent**: without `goBack` lgrai.app takes the server for an old one.
- What is of the moment is in `PASSES`; a new code that is not there ends the ask.
