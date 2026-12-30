//! The supervisor proper (FR-20 plan step P1-1): keep every child running, answer the control
//! channel, and take everything down cleanly when told to.
//!
//! Each child has a keeper task that owns it: start, wait, react ([`crate::backoff`]), and obey a
//! restart or a shutdown. The keepers publish their state; the control channel reads it. Nothing
//! else touches a child.

use crate::backoff::{Policy, Reaction};
use crate::child::{self, ChildSpec};
use crate::helper::LONGEST_GAP;
use crate::ipc::{self, Call, Request, Response};
use crate::serving::{Api, Serving};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    /// Listed, not started: it waits for another child (the API for its database).
    Pending,
    Starting,
    Running,
    /// Waiting out a backoff before the next start.
    Waiting,
    /// Left stopped: it exited with a code that says restarting cannot help, or it was shut down.
    Stopped,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildStatus {
    pub name: String,
    pub state: State,
    pub pid: Option<u32>,
    /// Starts since the supervisor started, the first one included.
    pub starts: u32,
    /// Failures in a row: the rung of the backoff ladder.
    pub failures: u32,
    pub last_exit: Option<i32>,
    pub reason: Option<String>,
    #[serde(skip)]
    pub since: Option<Instant>,
    #[serde(skip)]
    pub next_start: Option<Instant>,
}

impl ChildStatus {
    fn new(name: &str) -> Self {
        Self { name: name.to_string(), state: State::Starting, pid: None, starts: 0, failures: 0, last_exit: None, reason: None, since: None, next_start: None }
    }

    fn json(&self) -> serde_json::Value {
        let mut v = serde_json::to_value(self).unwrap_or_default();
        let now = Instant::now();
        v["sinceSecs"] = self.since.map(|t| now.duration_since(t).as_secs()).into();
        v["nextStartInSecs"] = self.next_start.map(|t| t.saturating_duration_since(now).as_secs()).into();
        v
    }
}

/// The name of the API's child: the one whose exits and time not served [`ApiWatch`] counts.
pub const API_CHILD: &str = "api";

/// How many of the API's latest exits the status lists the age of. More than any crash window holds.
const EXITS_LISTED: usize = 32;

/// How often the supervisor asks the API whether it serves while the API is still under watch. Once
/// it is clean the supervisor asks nothing more: each ask is a `/status` of the API, about seven
/// reads of its database, and from then on the asks others make (the update helper's watch, `lgr-server
/// status`, the uplink's health) are the only looks ([`ApiWatch::json`] says what that means).
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// B44 (FR-20.20): what the supervisor counts of its API since this process started. A switch to
/// another version starts the process, and so does every other start of it: a reboot, a restart
/// after a crash, an operator's restart of the service, and on Linux the night's re-exec in place
/// (#370, `night_restart.rs#reexec`), which is a new image in the same process. Each of those starts
/// the counts and `underWatch` again. A reload in place (setup, FR-20.18) is no start of the process
/// and keeps them ([`process_api_watch`]). The status says it as `apiWatch` ([`ApiWatch::json`]), and
/// the update helper fails a version by it (`helper.rs#Watch`): an API that exits again and again
/// under a supervisor that runs is no longer confirmed by the service's own uptime.
///
/// - Each exit of the API that the supervisor did not ask for, and each start that failed. A stop or
///   a restart it was asked for (`lgr-server restart api`, a reload, the service's own stop) is none.
/// - The time with no API that serves, since it last said it serves: the API's own `ok` on its
///   control socket, asked each second while it is under watch. ⚠ Not before it first served in
///   this process: the first start runs the migrations of every release skipped, and only the
///   deadline of the watch, 20 minutes, may judge how long those take. Once clean nothing asks on
///   the supervisor's own account: the time is then only what the asks of others saw (`json`).
/// - Whether it is still under watch: until the API has served `clean_secs` (the helper's five clean
///   minutes, as `update/helper.json` tunes them) with no exit in between. Then it is not, for the
///   rest of this process. The tills' turn reads that word (B56).
///
/// Every method takes `now`, seconds on this watch's own clock, so the tests run on a fake one.
#[derive(Debug, Clone)]
pub struct ApiWatch {
    base: Instant,
    exits: u32,
    /// When the latest exits were, at most [`EXITS_LISTED`], oldest first.
    exit_at: std::collections::VecDeque<u64>,
    served: bool,
    serving_since: Option<u64>,
    not_serving_since: Option<u64>,
    clean: bool,
    clean_secs: u64,
    last_look: Option<u64>,
    /// The stop of the API the supervisor asked for ([`ApiWatch::asked_to_stop`]): the time not
    /// served stands still from then until it serves again, exits unasked, or the pause's bound.
    asked: Option<Asked>,
    /// What a start after an asked stop is given before the pause ends: the update helper's down
    /// rule (`Tuning::down_secs`), as `update/helper.json` tunes it.
    start_secs: u64,
    /// B44 (the fresh review's F3): how many times a stop was asked or ended. A look whose ask began
    /// before the latest of them ([`ApiWatch::look_ticket`]) says nothing of the API that runs now.
    stop_marks: u64,
    /// FR-20.140: the numbers the update helper watches by, of which this keeps the watch of a version handed over to.
    rules: crate::helper::Tuning,
    /// Since when another version's API runs under this supervisor, the time of its asked stops left out.
    over: Option<u64>,
    /// Why that version failed its watch. Said until another serves.
    failed: Option<String>,
    /// FR-20.140: its seconds served since its last exit, less [`MISSED_COSTS`] for each one not served, and up to when they
    /// are counted. Clean once they reach `clean_secs`: a look missed now and then does not begin them again.
    ran: u64,
    ran_to: u64,
    /// One look alone that got no answer: its seconds, which cost only themselves until the next look is not served either,
    /// and when it ended.
    alone: Option<(u64, u64)>,
    /// FR-20.140: when the time was last read, and how long this watch's clock stood still ([`ApiWatch::tick`]).
    read_at: u64,
    stood_still: u64,
}

/// FR-20.140: what a second not served takes from the clean run of a version handed over to. An API that does not serve one
/// second in eleven never runs clean. ⚠ One look alone with no answer in its time costs only its own seconds: so does a good
/// API on a machine whose disk is busy. A refusal, an answer that says no, or a second look with none costs the ten.
const MISSED_COSTS: u64 = 10;

/// How long one look at the API waits for its answer.
const LOOK_WAITS: Duration = Duration::from_secs(2);

/// What a look takes before it asks ([`ApiWatch::look_ticket`]).
#[derive(Debug, Clone, Copy)]
pub struct Ticket {
    marks: u64,
    began: u64,
}

/// What one ask of the API's status came to ([`ApiWatch::looked_since`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Serves,
    /// It is not there, or its answer says that it does not serve.
    Refuses,
    /// No answer within [`LOOK_WAITS`].
    Silent,
}

impl Look {
    fn of(answer: &anyhow::Result<(u16, String)>, took: Duration) -> Self {
        match answer {
            a if says_it_serves(a) => Look::Serves,
            // The system's own timeout may end a tick of its clock early.
            Err(_) if took + Duration::from_millis(100) >= LOOK_WAITS => Look::Silent,
            _ => Look::Refuses,
        }
    }
}

/// B44: a stop of the API the supervisor asked for: since when, until when at most the stop itself
/// may run (the child's longest stop), when it really ended, and the start given after it.
#[derive(Debug, Clone, Copy)]
struct Asked {
    since: u64,
    stop_until: u64,
    stopped: Option<u64>,
    start_secs: u64,
}

impl Asked {
    /// Until when the time not served stands still for it: the stop's real end, or its bound while it
    /// runs, and the start the down rule gives after it (the fresh review of #1367, F1).
    fn until(&self) -> u64 {
        self.stopped.unwrap_or(self.stop_until).min(self.stop_until).saturating_add(self.start_secs)
    }
}

impl Default for ApiWatch {
    fn default() -> Self {
        Self::new()
    }
}

impl ApiWatch {
    pub fn new() -> Self {
        Self {
            base: Instant::now(),
            exits: 0,
            exit_at: Default::default(),
            served: false,
            serving_since: None,
            not_serving_since: None,
            clean: false,
            clean_secs: crate::helper::Tuning::default().clean_secs,
            last_look: None,
            asked: None,
            start_secs: crate::helper::Tuning::default().down_secs,
            stop_marks: 0,
            rules: Default::default(),
            over: None,
            failed: None,
            ran: 0,
            ran_to: 0,
            alone: None,
            read_at: 0,
            stood_still: 0,
        }
    }

    /// B52: another version's API serves from `now` on, by its own word. What was counted was the one before's: an exit
    /// of that one held against this one would send the shop back from a good version. It is under watch from here, and
    /// a look begun before says nothing of it.
    ///
    /// `another`: than this supervisor's own. It is judged here ([`ApiWatch::judge`]) until the restart that follows, and
    /// one's own version, gone back to, is not: there is nothing to go back to from it.
    pub fn handed_over(&mut self, now: u64, another: bool) {
        *self = Self {
            base: self.base,
            clean_secs: self.clean_secs,
            start_secs: self.start_secs,
            stop_marks: self.stop_marks.wrapping_add(1),
            served: true,
            serving_since: Some(now),
            rules: self.rules,
            over: another.then_some(now),
            ran_to: now,
            read_at: self.read_at,
            stood_still: self.stood_still,
            ..Self::new()
        };
    }

    /// As if the machine had slept for `secs`, for as long as the supervisor runs.
    #[cfg(all(test, not(target_os = "macos")))]
    fn sleeps(&mut self, secs: u64) {
        self.base = self.base.checked_sub(Duration::from_secs(secs)).unwrap();
    }

    pub fn set_rules(&mut self, rules: crate::helper::Tuning) {
        self.rules = rules;
    }

    /// FR-20.140 (rows 11, 12 and 80): the watch of the version handed over to, by the update helper's numbers, for as long
    /// as this supervisor runs it: in a shop that never closes, for days. The verdict is said in the status (`failed`), and
    /// the helper, woken for it (`updates.rs#wake_while_marked`), goes back.
    ///
    /// ⚠ After a look, never before one (FR-20.140), and by this watch's own clock: a verdict has no way off the failed list,
    /// so a machine that slept, or one look missed now and then, must not make one.
    pub fn judge(&mut self, now: u64) {
        let Some(over) = self.over.filter(|_| self.failed.is_none()) else { return };
        self.settle(now);
        let r = &self.rules;
        let exits = self.exit_at.iter().filter(|at| now.saturating_sub(**at) < r.crash_window_secs).count();
        let away = self.not_serving_since.map_or(0, |since| self.asked.map_or(now, |a| a.since).saturating_sub(since));
        self.failed = if exits as u32 >= r.crash_limit {
            Some(format!("its API exited {exits} times within {} s", r.crash_window_secs))
        } else if away >= r.down_secs {
            Some(format!("its API has not served for {away} s"))
        } else if !self.clean && self.asked.is_none() && now.saturating_sub(over) >= r.deadline_secs {
            Some(format!("it did not run cleanly for {} s within {} s", self.clean_secs, r.deadline_secs))
        } else {
            None
        };
        if let Some(why) = &self.failed {
            tracing::error!(%why, "THE VERSION HANDED OVER TO FAILED ITS WATCH: the update helper goes back from it");
        }
    }

    /// Whether the API is asked each second: under watch, and after it for as long as [`ApiWatch::judge`] may fail it.
    fn looks(&self) -> bool {
        self.failed.is_none() && (!self.clean || self.over.is_some())
    }

    /// The version handed over to has served its clean time, and is watched here alone from then on: no run of the update
    /// helper is needed before it fails or the service starts again.
    pub fn watches_alone(&self) -> bool {
        self.clean && self.over.is_some() && self.failed.is_none()
    }

    /// Why the version handed over to failed its watch: the helper goes back from it.
    pub fn why_it_failed(&self) -> Option<&str> {
        self.failed.as_deref()
    }

    /// Seconds on this watch's clock.
    pub fn now(&mut self) -> u64 {
        self.tick(self.base.elapsed().as_secs())
    }

    /// [`ApiWatch::now`] at `real` seconds since the base. FR-20.140: while a version handed over to is judged, a time in
    /// which nobody looked counts as [`LONGEST_GAP`] seconds: Windows counts a machine's sleep, in which nothing is served and
    /// nothing fails. ⚠ Never as none: where this supervisor itself runs only now and then, a bad version would not be judged.
    fn tick(&mut self, real: u64) -> u64 {
        let gap = real.saturating_sub(std::mem::replace(&mut self.read_at, real));
        if gap > LONGEST_GAP && self.over.is_some() && self.looks() {
            self.stood_still += gap - LONGEST_GAP;
        }
        real.saturating_sub(self.stood_still)
    }

    /// The clean time the update helper is tuned to (`update/helper.json`), so the word and the
    /// helper's confirmation agree on a lane that runs in minutes.
    pub fn set_clean_secs(&mut self, secs: u64) {
        self.clean_secs = secs;
    }

    /// The time a start after an asked stop is given (the helper's down rule, `update/helper.json`).
    pub fn set_start_secs(&mut self, secs: u64) {
        self.start_secs = secs;
    }

    /// B44 (the step-1 review's F4): the supervisor asks the API to stop: `lgr-server restart api`, a
    /// reload in place (setup), the service's own stop. Its stop and its start are no time not served:
    /// the stop waits up to `LGR_STOP_WAIT_MS` (25 s by default) for a request, and for each fiscal
    /// operation in flight until it ends (`graceful-stop.ts`, up to 1710 s), which counted would fail a
    /// good version at the three minutes. The count stands still from here until the API serves again
    /// after the stop has ended, or exits unasked (a crash, or a start that failed, counts as before).
    /// `grace` is the child's longest grace (`ChildSpec::longest_grace`): the pause lasts as long as
    /// the stop really takes ([`ApiWatch::stop_ended`]), its longest stop at most, and then the start
    /// the down rule gives (the fresh review of #1367, F1). An API that never serves again after an
    /// asked restart (a start that hangs before it listens) is counted from the ask once the pause has
    /// run out, and the helper's down rule judges it.
    ///
    /// A second ask while the pause of the first still runs (a restart asked again before the API
    /// served) keeps the first ask's time, from which a start that never serves is counted, and
    /// pauses for the new stop as for the first: its end is not yet known, and the start after it has
    /// its full time (the fresh review of #1370, F4).
    pub fn asked_to_stop(&mut self, now: u64, grace: Duration) {
        self.stop_marks = self.stop_marks.wrapping_add(1);
        // A pause that already ran out counts from its ask before this one begins.
        self.settle(now);
        let stop_until = now.saturating_add(crate::child::longest_stop(grace).as_secs());
        match self.asked.as_mut() {
            Some(asked) => {
                asked.stop_until = stop_until;
                asked.stopped = None;
                asked.start_secs = self.start_secs;
            }
            None => self.asked = Some(Asked { since: now, stop_until, stopped: None, start_secs: self.start_secs }),
        }
    }

    /// B44: the asked stop has ended (`Running::stop` returned): from now the start has the down
    /// rule's time, and a look that began before now says nothing of the API that starts.
    pub fn stop_ended(&mut self, now: u64) {
        self.stop_marks = self.stop_marks.wrapping_add(1);
        if let Some(asked) = self.asked.as_mut() {
            asked.stopped.get_or_insert(now);
        }
    }

    /// B44: what a look takes before it asks the API, and gives [`ApiWatch::looked_since`].
    pub fn look_ticket(&self, now: u64) -> Ticket {
        Ticket { marks: self.stop_marks, began: now }
    }

    /// B44: how long an asked stop of a child with this `grace` stands the count still at most, when
    /// its stop takes all it may: its longest stop (`child::longest_stop`: the ask, the grace, the
    /// grace again after the signal), and then the start the helper's down rule gives an API that
    /// stopped serving (`Tuning::down_secs`, [`ApiWatch::set_start_secs`]). With today's grace
    /// 5 + 40 + 40 + 180 = 265 s; with the API's long grace 5 + 1725 + 1725 + 180 = 3635 s. A stop that ends
    /// sooner ends the pause sooner ([`ApiWatch::stop_ended`]).
    #[cfg(test)]
    pub fn pause_secs(&self, grace: Duration) -> u64 {
        crate::child::longest_stop(grace).as_secs().saturating_add(self.start_secs)
    }

    /// An asked stop whose pause has run out by `at` ends: the count resumes FROM THE ASK, the time of
    /// the stop and the start that never served counted, and so does any time not served before it.
    fn settle(&mut self, at: u64) {
        if let Some(asked) = self.asked.filter(|a| at >= a.until()) {
            self.asked = None;
            self.ran = 0;
            if self.served {
                self.not_serving_since = Some(self.not_serving_since.map_or(asked.since, |since| since.min(asked.since)));
            }
        }
    }

    /// The count goes on from where it stood when the stop was asked, with the time since left out.
    fn resume(&mut self, now: u64) {
        if let Some(asked) = self.asked.take() {
            self.over = self.over.map(|over| over + now.saturating_sub(asked.since));
            self.not_serving_since = self.not_serving_since.map(|since| since + now.saturating_sub(asked.since));
        }
    }

    /// The API exited, or did not start, and the supervisor had not asked it to.
    pub fn exited(&mut self, now: u64) {
        self.settle(now);
        self.resume(now);
        self.exits = self.exits.saturating_add(1);
        self.exit_at.push_back(now);
        while self.exit_at.len() > EXITS_LISTED {
            self.exit_at.pop_front();
        }
        // A clean stretch is one with no exit in it.
        self.serving_since = None;
        (self.ran, self.ran_to, self.alone) = (0, now, None);
        // Under watch the supervisor asks each second, so the exit is when it stopped serving. Once
        // clean nothing asks for it: an exit then says nothing of how long it stays down (a restart
        // 5 s later may serve again), and the next ask that finds it not serving starts the time.
        if self.served && (!self.clean || self.over.is_some()) && self.not_serving_since.is_none() {
            self.not_serving_since = Some(now);
        }
    }

    /// What one ask of the API's status said, the ask begun now: whether it serves. The tests' look.
    #[cfg(test)]
    pub fn looked(&mut self, now: u64, serving: bool) {
        self.looked_since(self.look_ticket(now), now, if serving { Look::Serves } else { Look::Refuses });
    }

    /// What one ask of the API's status said, whose `ticket` ([`ApiWatch::look_ticket`]) was taken
    /// before it asked. B44 (the fresh review of #1367, F3): an ask begun before the latest stop asked
    /// or ended is dropped, since the API that answered it may be the one stopped since; and while an
    /// asked stop runs, an answer that says it serves is the API being stopped, which clears nothing.
    pub fn looked_since(&mut self, ticket: Ticket, now: u64, look: Look) {
        if ticket.marks != self.stop_marks {
            return;
        }
        let serving = look == Look::Serves && self.asked.is_none_or(|a| a.stopped.is_some());
        self.last_look = Some(now);
        let was_asked = self.asked.is_some();
        let served_before = self.not_serving_since.is_none();
        if serving {
            // An API asked to stop serves again: the stop and the start are over.
            self.resume(now);
            self.served = true;
            self.not_serving_since = None;
            let since = *self.serving_since.get_or_insert(now);
            if self.over.is_none() && now.saturating_sub(since) >= self.clean_secs {
                self.clean = true;
            }
        } else {
            self.settle(now);
            self.serving_since = None;
            // Not while it stops and starts again because it was asked to.
            if self.served && self.not_serving_since.is_none() && self.asked.is_none() {
                self.not_serving_since = Some(now);
            }
        }
        // The time since the look before is served when both found it serving, and none of an asked stop's is counted.
        let secs = now.saturating_sub(std::mem::replace(&mut self.ran_to, now));
        let alone = self.alone.take();
        // ⚠ The status asks too, on its own account (the helper's watch, each second): one hang that both met is one.
        let same = alone.filter(|(_, ended)| ticket.began <= *ended);
        self.ran = if was_asked && (serving || self.asked.is_some()) {
            self.ran
        } else if serving && served_before {
            self.ran + secs
        } else if look == Look::Silent && (served_before || same.is_some()) {
            self.alone = Some(same.map_or((secs, now), |(before, ended)| (before + secs, ended)));
            self.ran.saturating_sub(secs)
        } else if serving && alone.is_some() {
            self.ran.saturating_sub(secs)
        } else {
            // And what the look before it, no longer alone, was let off.
            let let_off = alone.map_or(0, |(before, _)| before * (MISSED_COSTS - 1));
            self.ran.saturating_sub(secs.saturating_mul(MISSED_COSTS).saturating_add(let_off))
        };
        self.clean |= serving && self.over.is_some() && self.ran >= self.clean_secs;
    }

    /// Whether it is time for the supervisor to ask the API: every second while it is under watch,
    /// never when the status asked it within that second, and never again once clean.
    fn due(&self, now: u64) -> bool {
        self.looks() && self.last_look.is_none_or(|at| now.saturating_sub(at) >= LOOK_EVERY.as_secs())
    }

    /// Still under watch: the API has not yet served its clean time with no exit.
    pub fn under_watch(&self) -> bool {
        !self.clean
    }

    /// The status's `apiWatch`, the contract the update helper and the tills' turn (B56) read:
    /// - `exits`: the API's exits since this process started, the switch;
    /// - `exitSecsAgo`: how long ago the latest of them were, at most 32, oldest first;
    /// - `served`: whether it has served at all since then;
    /// - `notServingSecs`: how long it has not served, `null` while it serves and before it first
    ///   served. Under watch, since its exit or the first ask that found it not serving (the
    ///   supervisor asks each second). Once clean the supervisor asks nothing more, so it is what the
    ///   asks of others saw (the update helper's watch, `lgr-server status`, the uplink's health,
    ///   each of which asks the API just before it reads this): from the first ask that found it not
    ///   serving to the latest ask, `null` until an ask found it so, and never "down since it went
    ///   clean" for an API nobody asked. An exit once clean starts nothing by itself. It stands
    ///   still while the API stops and starts again because it was asked to (`stopAskedSecs`), for
    ///   `stopAskedLimitSecs` at most, and is then counted from the ask;
    /// - `stopAskedSecs`: how long ago the supervisor asked the API to stop, a restart or a reload,
    ///   `null` once it serves again, exited unasked since, or the pause ran out
    ///   ([`ApiWatch::asked_to_stop`]);
    /// - `stopAskedLimitSecs`: how long that pause may last, from the ask: while the stop runs, to its
    ///   longest end (`child::longest_stop` of the child's longest grace), once it ended
    ///   ([`ApiWatch::stop_ended`]), to its real end; then the start the down rule gives
    ///   (`Asked::until` less `since`), `null` with it;
    /// - `underWatch`: the version that runs is still under watch, its API has not yet served
    ///   `cleanSecs` with no exit; one handed over to, less ten seconds for each second it did not serve, a look alone with no answer but its own (FR-20.140). A status with no `apiWatch` (a supervisor from before it) is
    ///   unknown, never clean;
    /// - `failed`: why the version handed over to failed its watch ([`ApiWatch::judge`]), `null` while it has not. A status
    ///   without the word is of a supervisor that does not judge: the update helper then watches on by itself.
    pub fn json(&self, now: u64) -> serde_json::Value {
        // Once clean, as far as the latest ask saw: no ask, no time.
        let seen = if self.clean && !self.looks() { self.last_look.unwrap_or(now).min(now) } else { now };
        // An asked stop whose pause ran out, as far as that time was seen.
        let mut me = self.clone();
        me.settle(seen);
        // Still asked to stop: as far as the ask.
        let seen = me.asked.map_or(seen, |asked| seen.min(asked.since));
        serde_json::json!({
            "exits": self.exits,
            "exitSecsAgo": self.exit_at.iter().map(|at| now.saturating_sub(*at)).collect::<Vec<_>>(),
            "served": self.served,
            "notServingSecs": me.not_serving_since.map(|since| seen.saturating_sub(since)),
            "underWatch": self.under_watch(),
            "cleanSecs": self.clean_secs,
            "stopAskedSecs": me.asked.map(|asked| now.saturating_sub(asked.since)),
            "stopAskedLimitSecs": me.asked.map(|asked| asked.until() - asked.since),
            "failed": self.failed,
        })
    }
}

/// The one [`ApiWatch`] of this process: a reload (setup, FR-20.18) starts another round of the
/// supervisor in the same process, and the version, so its count, stays the same. Every start of
/// the process (a switch, a reboot, a crash's or an operator's restart, the night's re-exec in place
/// on Linux) begins a new one.
pub fn process_api_watch() -> Arc<Mutex<ApiWatch>> {
    static WATCH: std::sync::OnceLock<Arc<Mutex<ApiWatch>>> = std::sync::OnceLock::new();
    WATCH.get_or_init(|| Arc::new(Mutex::new(ApiWatch::new()))).clone()
}

/// `lgr-server status`'s line for [`ApiWatch`], in step with `--json`: nothing from a supervisor that
/// does not count (one from before it, or one with no control socket to ask).
pub fn api_watch_line(status: &serde_json::Value) -> Option<String> {
    let api = &status["apiWatch"];
    let exits = api["exits"].as_u64()?;
    let serving = match (api["stopAskedSecs"].as_u64(), api["notServingSecs"].as_u64(), api["served"].as_bool()) {
        // B44: an asked stop and start is neither serving nor counted as not serving.
        (Some(asked), _, _) => match api["stopAskedLimitSecs"].as_u64() {
            Some(limit) => format!("restarting on request for {asked} s (counted as not serving after {limit} s)"),
            None => format!("restarting on request for {asked} s"),
        },
        (None, Some(secs), _) => format!("not serving for {secs} s"),
        (None, None, Some(true)) => "serving".to_string(),
        _ => "not served yet".to_string(),
    };
    let watched = match crate::helper::under_watch(status) {
        Some(true) => format!("; under watch until it serves {} s with no exit", api["cleanSecs"].as_u64().unwrap_or(300)),
        Some(false) => String::new(),
        None => "; under watch: unknown".to_string(),
    };
    Some(format!("  api      {serving}, {exits} exits since the start{watched}"))
}

/// FR-20.140: `lgr-server status`'s line for the errors since a handover, of how many answers, and what is known of before. None
/// without a handover, nor before it answered or exited: a zero of nothing says nothing. ⚠ Its exits stand beside them: an
/// API that is down answers no error.
pub fn error_answers_line(status: &serde_json::Value) -> Option<String> {
    let e = &status["errorAnswers"];
    let of = |e: &serde_json::Value| Some((e["errors"].as_u64()?, e["answers"].as_u64()?));
    let ((n, answers), secs, exits) = (of(e)?, e["secs"].as_u64()?, e["exits"].as_u64().unwrap_or(0));
    if answers == 0 && exits == 0 {
        return None;
    }
    let before = of(&e["before"]).map(|(n, answers)| format!("; before it {n} in {answers}")).unwrap_or_default();
    let exits = if exits > 0 { format!("; its API ended by itself {exits} times") } else { String::new() };
    Some(format!("  errors   {n} in {answers} answers in the {} min since the handover{before}{exits} (of all requests, those the pages make by themselves too: a few failed sales are a small share; a 503 is counted as no error)", secs / 60))
}

/// Whether the API's status says it serves: its own `ok`, which a stopping API says `false`.
fn says_it_serves(answer: &anyhow::Result<(u16, String)>) -> bool {
    match answer {
        Ok((200, body)) => serde_json::from_str::<serde_json::Value>(body).is_ok_and(|v| v["ok"] == true),
        _ => false,
    }
}

/// [`look_at_api`], and again for each API that is handed over to (B52).
pub(crate) async fn look_at_each_api(sup: Arc<Supervisor>) {
    loop {
        look_at_api(&sup).await;
        sup.look_again.notified().await;
    }
}

/// Ask the API whether it serves, each second while it is under watch, and end once it is clean:
/// clean is for the rest of the process, and a reload's round ends here at once ([`ApiWatch`]). Another version's is asked
/// until it fails or the process ends.
async fn look_at_api(sup: &Supervisor) {
    loop {
        tokio::time::sleep(LOOK_EVERY).await;
        let (looks, due, ticket) = {
            let mut w = sup.api_watch.lock().unwrap();
            let now = w.now();
            (w.looks(), w.due(now), w.look_ticket(now))
        };
        if !looks {
            return;
        }
        let look = match sup.api_control().filter(|_| due) {
            Some((socket, secret)) => {
                let asked = Instant::now();
                let answer = crate::control::call(&socket, &secret, "GET", "/status", LOOK_WAITS).await;
                Some(Look::of(&answer, asked.elapsed()))
            }
            None => None,
        };
        let mut w = sup.api_watch.lock().unwrap();
        let now = w.now();
        if let Some(look) = look {
            w.looked_since(ticket, now, look);
        }
        w.judge(now);
    }
}

enum Ctl {
    Restart,
    Shutdown,
    /// B52: keep this process from now on, and its spec, in place of what is kept.
    Adopt(Box<Adopted>),
    /// B52: stop it, and wait: for another to keep, or to start it again by its own spec once [`Halted`] is let go.
    Halt(Halt),
}

/// B52: a child is stopped and its keeper waits. ⚠ Let go, by whatever way, the keeper starts the child again: so it is
/// given to what must be gone first (`standby.rs#Taken::hold_back`).
pub struct Halted {
    _let_go: tokio::sync::oneshot::Sender<std::convert::Infallible>,
}

struct Halt {
    grace: Duration,
    /// What it is stopped in spite of.
    past: crate::handover::Past,
    /// `Err`: it goes on, and this is at work in it.
    stopped: tokio::sync::oneshot::Sender<Result<(), Vec<serde_json::Value>>>,
    let_go: tokio::sync::oneshot::Receiver<std::convert::Infallible>,
}

/// What a keeper does next that was told to stop its child and wait.
enum AfterHalt {
    Adopt(Box<Adopted>),
    Again,
    End,
}

impl Halt {
    /// Says that the child is stopped, and waits. ⚠ An order first: an [`Adopted`] carries the [`Halted`] with it.
    async fn wait(self, ctl: &mut mpsc::Receiver<Ctl>) -> AfterHalt {
        let Halt { stopped, mut let_go, .. } = self;
        let _ = stopped.send(Ok(()));
        loop {
            tokio::select! {
                biased;
                order = ctl.recv() => match order {
                    Some(Ctl::Adopt(next)) => return AfterHalt::Adopt(next),
                    // Refused where it is asked, but for one on its way already.
                    Some(Ctl::Restart) => tracing::warn!("not started again on request: another version's API is taking over"),
                    // Only one handover runs, and its own is the one waited for.
                    Some(Ctl::Halt(_)) => tracing::error!("told twice to stop and wait"),
                    Some(Ctl::Shutdown) | None => return AfterHalt::End,
                },
                _ = &mut let_go => return AfterHalt::Again,
            }
        }
    }
}

/// B52: the API that was handed over to, for the keeper of the one before it.
struct Adopted {
    running: child::Running,
    spec: ChildSpec,
    /// Says who serves, and where the ingresses send. Run by the keeper as it takes this one: with no keeper to take it,
    /// who serves is as it was.
    serves: Box<dyn FnOnce() + Send>,
    kept: tokio::sync::oneshot::Sender<()>,
    /// It is of another version than this supervisor.
    another: bool,
    /// The API before waits, stopped. ⚠ Last, so that it is let go after the process, when this is dropped unread.
    _before: Option<Halted>,
}

impl Adopted {
    /// Nothing of the child before stays: neither its spec, by which it would be started again beside this one, nor its
    /// failures and exits, which would be this one's.
    fn take_over(self, status: &Mutex<ChildStatus>, api: Option<&Mutex<ApiWatch>>, failures: &mut u32) -> (ChildSpec, Option<child::Running>) {
        (self.serves)();
        *failures = 0;
        {
            let mut s = status.lock().unwrap();
            (s.pid, s.failures, s.last_exit) = (None, 0, None);
        }
        if let Some(w) = api {
            let mut w = w.lock().unwrap();
            let now = w.now();
            w.handed_over(now, self.another);
        }
        let _ = self.kept.send(());
        (self.spec, Some(self.running))
    }
}

/// #1642: says that the API starts on this port, with this secret, from now on: who serves, and where the ingresses send.
type Moves = Box<dyn Fn(u16, &str) + Send>;

/// #1642: the API's port was free when it was picked, and another program can have taken it since: before the first start, or
/// while the API was away. The API opens its port for itself alone and ends where it cannot, so each start would end the same
/// way for as long as the other one stays. It starts on another port then. One that is taken between this look and the API's own
/// ask costs that start, and the next one looks again.
///
/// ⚠ With a secret of its own: until this look, what waited for the API can have been sent to that other program, with the
/// secret in it, and who knows it is the supervisor to an API.
fn take_a_free_port(spec: &mut ChildSpec, moves: &Moves) {
    let Some(port) = spec.env.get("PORT").and_then(|p| p.parse().ok()).filter(|p| crate::front::port_taken(*p)) else { return };
    match crate::front::free_loopback_port() {
        Ok(free) => {
            tracing::warn!(child = %spec.name, port, free, "another program has the API's loopback port: it starts on another one");
            let new = crate::front::random_token();
            spec.env.insert("PORT".into(), free.to_string());
            spec.env.insert("LGR_FRONT_SECRET".into(), new.clone());
            if let child::Stop::Control { secret, .. } = &mut spec.stop {
                secret.clone_from(&new);
            }
            moves(free, &new);
        }
        Err(e) => tracing::error!(child = %spec.name, port, error = %format!("{e:#}"), "another program has the API's loopback port, and no other was found"),
    }
}

/// Keep `spec` running until shut down.
///
/// `api` is the API's [`ApiWatch`], given to its keeper only: an exit the supervisor did not ask
/// for, and a start that failed, are counted there. `moves`, the API's keeper's too: see [`take_a_free_port`].
async fn keep(mut spec: ChildSpec, status: Arc<Mutex<ChildStatus>>, mut ctl: mpsc::Receiver<Ctl>, policy: Policy, api: Option<Arc<Mutex<ApiWatch>>>, moves: Option<Moves>) {
    let set = |f: &dyn Fn(&mut ChildStatus)| f(&mut status.lock().unwrap());
    let exited = || {
        if let Some(w) = &api {
            let mut w = w.lock().unwrap();
            let now = w.now();
            w.exited(now);
        }
    };
    let mut failures = 0u32;
    let mut adopted: Option<child::Running> = None;
    'outer: loop {
        // Told to stop and wait, in whichever state.
        let mut halt: Option<Halt> = None;
        set(&|s| {
            s.state = State::Starting;
            s.next_start = None;
        });
        if let (None, Some(moves)) = (&adopted, &moves) {
            take_a_free_port(&mut spec, moves);
        }
        let started = Instant::now();
        let reaction = match adopted.take().map_or_else(|| child::spawn(&spec), Ok) {
            Err(e) => {
                tracing::error!(child = %spec.name, error = %e, "could not start");
                exited();
                let (reaction, f) = policy.decide(None, Duration::ZERO, failures);
                failures = f;
                set(&|s| {
                    s.failures = failures;
                    s.reason = Some(format!("could not start: {e}"));
                });
                Some(reaction)
            }
            Ok(mut running) => {
                let pid = running.child.id();
                tracing::info!(child = %spec.name, pid, "started");
                set(&|s| {
                    s.state = State::Running;
                    s.pid = pid;
                    s.starts += 1;
                    s.since = Some(started);
                    s.reason = None;
                });
                // Again only for a child that was asked to stop if nothing is at work, and goes on.
                loop { tokio::select! {
                    exit = running.child.wait() => {
                        let code = exit.ok().and_then(|s| s.code());
                        let (reaction, f) = policy.decide(code, started.elapsed(), failures);
                        failures = f;
                        tracing::warn!(child = %spec.name, ?code, failures, ?reaction, "exited");
                        exited();
                        set(&|s| {
                            s.pid = None;
                            s.last_exit = code;
                            s.failures = failures;
                            s.reason = Some(match code {
                                Some(c) => format!("exited with {c}"),
                                None => "killed".to_string(),
                            });
                        });
                        break Some(reaction);
                    }
                    cmd = ctl.recv() => {
                        if let Some(Ctl::Adopt(next)) = cmd {
                            // ⚠ Two would serve. The API that is handed over from is stopped before, so this is one
                            // that was started again meanwhile: ended at once, with no ask.
                            tracing::error!(child = %spec.name, pid, "it still ran when another took over: ended");
                            running.kill().await;
                            (spec, adopted) = next.take_over(&status, api.as_deref(), &mut failures);
                            continue 'outer;
                        }
                        // The grace of a stop in a handover, and whether it is asked already.
                        let mut handover = None;
                        let cmd = match cmd {
                            Some(Ctl::Halt(h)) => match running.stop_if_idle(&spec.stop).await {
                                child::IfIdle::AtWork(work) if work.is_empty() || !h.past.leaves(work.clone()).is_empty() => {
                                    let _ = h.stopped.send(Err(h.past.leaves(work)));
                                    continue;
                                }
                                said => {
                                    handover = Some((h.grace, matches!(said, child::IfIdle::Stops)));
                                    Some(Ctl::Halt(h))
                                }
                            },
                            cmd => cmd,
                        };
                        // B44: a stop asked for, a restart's or a shutdown's (a reload's too): its time,
                        // and the start's after it, is no time not served, for as long as the stop really
                        // takes (the child's longest stop at most) and then the start the down rule gives.
                        if let Some(w) = &api {
                            let mut w = w.lock().unwrap();
                            let now = w.now();
                            w.asked_to_stop(now, spec.longest_grace());
                        }
                        let code = match handover {
                            Some((idle, asked)) => running.stop_in_a_handover(&spec.stop, spec.grace, idle, asked).await,
                            None => running.stop(&spec.stop, spec.grace).await,
                        };
                        if let Some(w) = &api {
                            let mut w = w.lock().unwrap();
                            let now = w.now();
                            w.stop_ended(now);
                        }
                        tracing::info!(child = %spec.name, ?code, "stopped");
                        set(&|s| { s.pid = None; s.last_exit = code; });
                        match cmd {
                            Some(Ctl::Restart) => {
                                failures = 0;
                                set(&|s| { s.failures = 0; s.reason = Some("restarted on request".into()); });
                                continue 'outer;
                            }
                            Some(Ctl::Halt(h)) => {
                                halt = Some(h);
                                break None;
                            }
                            _ => break 'outer,
                        }
                    }
                } }
            }
        };
        match reaction {
            None => {}
            Some(Reaction::Respawn(delay)) => {
                set(&|s| {
                    s.state = State::Waiting;
                    s.next_start = Some(Instant::now() + delay);
                });
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    cmd = ctl.recv() => match cmd {
                        Some(Ctl::Restart) => { failures = 0; set(&|s| s.failures = 0); }
                        Some(Ctl::Adopt(next)) => {
                            (spec, adopted) = next.take_over(&status, api.as_deref(), &mut failures);
                        }
                        Some(Ctl::Halt(h)) => halt = Some(h),
                        _ => break 'outer,
                    },
                }
            }
            Some(Reaction::Stop) => {
                tracing::error!(child = %spec.name, "left stopped: restarting cannot help");
                set(&|s| s.state = State::Stopped);
                match ctl.recv().await {
                    Some(Ctl::Restart) => {
                        failures = 0;
                        set(&|s| s.failures = 0);
                    }
                    Some(Ctl::Adopt(next)) => {
                        (spec, adopted) = next.take_over(&status, api.as_deref(), &mut failures);
                    }
                    Some(Ctl::Halt(h)) => halt = Some(h),
                    _ => break 'outer,
                }
            }
        }
        if let Some(h) = halt {
            set(&|s| {
                s.state = State::Waiting;
                s.next_start = None;
                s.reason = Some("stopped, while another version's API takes over".into());
            });
            match h.wait(&mut ctl).await {
                AfterHalt::Adopt(next) => {
                    (spec, adopted) = next.take_over(&status, api.as_deref(), &mut failures);
                }
                AfterHalt::Again => {
                    failures = 0;
                    set(&|s| s.failures = 0);
                }
                AfterHalt::End => break 'outer,
            }
        }
    }
    set(&|s| {
        s.state = State::Stopped;
        s.pid = None;
        s.next_start = None;
        if s.reason.is_none() {
            s.reason = Some("shut down".into());
        }
    });
}

/// A child as the supervisor holds it: its published state, and, once it has one, its keeper and
/// the channel that gives the keeper its orders. A child waiting on another (the API on its
/// database) is listed before it has a keeper, so the status says what it waits for.
struct Kept {
    status: Arc<Mutex<ChildStatus>>,
    ctl: Option<mpsc::Sender<Ctl>>,
    keeper: Option<tokio::task::JoinHandle<()>>,
}

pub struct Supervisor {
    started: Instant,
    policy: Policy,
    children: Mutex<Vec<Kept>>,
    /// The ways in (FR-20.16): closed first on a stop, before any child is asked to stop.
    ingresses: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// Which API serves (`serving.rs`): the process's own in a supervisor that runs.
    serving: Arc<Serving>,
    /// B52: the looks at the API begin again, though they had ended once it was clean.
    look_again: tokio::sync::Notify,
    /// FR-20.20: when an update installs (`updates.rs`). None until registered and started.
    updates: Mutex<Option<std::sync::Arc<crate::updates::Updates>>>,
    /// FR-20.138: what another version's API is started from ([`crate::switch_asks`]).
    beside: Mutex<Option<crate::switch_asks::Beside>>,
    /// The front as the status shows it (never its secret).
    front: Mutex<serde_json::Value>,
    /// What the children use (the egress proxy): stopped last, after every child.
    services: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// The connections the ingresses accepted: ended after every child, so none outlives this
    /// round (FR-20.18, `ingress::Connections`).
    connections: crate::ingress::Connections,
    /// The LAN identity, once its ingress is open: what `ca-rotate` announces on, and what the
    /// status says of the CA in force (FR-20.30).
    lan: Mutex<Option<std::sync::Arc<Mutex<crate::certs::LanIdentity>>>>,
    /// What `register` needs (FR-20.2): the data directory, and the client that reaches global.
    registrar: Mutex<Option<std::sync::Arc<Registrar>>>,
    /// Per uplink channel (FR-20.52): what the status shows of it.
    uplink: crate::uplink::Status,
    /// FR-20.56: the desktop release this master keeps for its tills.
    releases: crate::uplink::Status,
    /// #370: what the night restart says (`night_restart.rs`).
    night_restart: crate::uplink::Status,
    /// FR-20 P1-2: what the database says of itself, and where the raise of its compatibility
    /// version stands (`fcv.rs`). Null until the supervised mongod has said something; with no
    /// supervised mongod (the operator's own database) only its `state` says so: `external`.
    database: crate::uplink::Status,
    /// #1062: the version of the home this process runs (`HOME.json`) and the versioned root it runs
    /// from, if it is one. Set once, at the start.
    home: Mutex<Option<(String, Option<crate::install::Root>)>>,
    /// B44: the API's exits and time not served since this process started, and whether it is
    /// still under watch. The process's own ([`process_api_watch`]) in a supervisor that runs.
    api_watch: Arc<Mutex<ApiWatch>>,
    /// B52: another version's API beside the one that serves, and what became of the last one.
    standby: Mutex<StandbySlot>,
    way: Arc<Mutex<Option<Arc<crate::ingress::Way>>>>,
    /// #370: asked to stop and start again in place.
    reexec: tokio::sync::Notify,
    /// FR-20.18: setup applied a setting, or `setup reset` reopened it: start again in this process.
    reload: tokio::sync::Notify,
}

/// B52: at most one standby. `closed` once this round stops, under the same lock: none is started after that.
#[derive(Default)]
struct StandbySlot {
    closed: bool,
    handle: Option<crate::standby::Handle>,
    refused: Option<crate::standby::Report>,
    /// The handover that runs, or the last one.
    handing: Option<tokio::task::JoinHandle<()>>,
    handover: Option<crate::handover::Reported>,
}

impl StandbySlot {
    fn hands_over(&self) -> bool {
        self.handing.as_ref().is_some_and(|h| !h.is_finished())
    }
}

/// #1062: the version the update state points the service at, when it is not `runs`, the one this
/// process runs: installed, and run from the service's next start. A package on Linux moves the
/// pointer and restarts nothing. `None` while they agree, and with no state to read (an install
/// with no versioned root: an image, a home unpacked by hand).
///
/// B52: and `None` between a handover and the pointer's move, when the state still points at `home`, the version handed
/// over from, and marks the attempt at the one that serves: nothing waits, the pointer is about to follow.
pub fn waits_for_restart(state: Option<&crate::install::UpdateState>, runs: &str, home: &str) -> Option<String> {
    let s = state?;
    let pointer_follows = runs != home && s.current == home && s.attempting.as_ref().is_some_and(|a| a.version == runs);
    (!s.current.is_empty() && s.current != runs && !pointer_follows).then(|| s.current.clone())
}

/// What [`Supervisor::serve`] returns when it is to start again in this process (setup, FR-20.18),
/// never an exit code: `run_supervisor_blocking` takes it and runs another round.
pub const RELOAD: i32 = -1;

/// The data directory, whose `keys/node.key` and `state/` a registration reads and writes, and the
/// client that reaches global through the machine's proxy rules.
pub struct Registrar {
    pub data: PathBuf,
    pub client: crate::https::Https,
    /// A registration wakes the uplink, so it connects at once instead of on its next look.
    pub wake: tokio::sync::Notify,
}

impl Supervisor {
    pub fn new(policy: Policy) -> Self {
        Self { started: Instant::now(), policy, children: Mutex::new(vec![]), ingresses: Mutex::new(vec![]), serving: Default::default(), look_again: tokio::sync::Notify::new(), updates: Mutex::new(None), beside: Mutex::new(None), front: Mutex::new(serde_json::Value::Null), services: Mutex::new(vec![]), connections: Default::default(), lan: Mutex::new(None), registrar: Mutex::new(None), uplink: std::sync::Arc::new(Mutex::new(serde_json::json!({}))), releases: std::sync::Arc::new(Mutex::new(serde_json::Value::Null)), night_restart: std::sync::Arc::new(Mutex::new(serde_json::Value::Null)), database: std::sync::Arc::new(Mutex::new(serde_json::Value::Null)), home: Mutex::new(None), api_watch: Arc::new(Mutex::new(ApiWatch::new())), standby: Default::default(), way: Default::default(), reexec: tokio::sync::Notify::new(), reload: tokio::sync::Notify::new() }
    }

    /// The supervisor of one round of [`run`]: each round of this process, a reload's too, shares the
    /// process's one [`ApiWatch`] ([`process_api_watch`]) and its one [`Serving`].
    fn of_process(policy: Policy) -> Self {
        Self { api_watch: process_api_watch(), serving: Serving::of_process(), ..Self::new(policy) }
    }

    /// Stop everything and start again in this process, with what the configuration says now
    /// (FR-20.18): what setup chose takes effect as it would at a start. The service manager sees
    /// no exit and no restart, so the update helper counts none (#369).
    pub fn request_reload(&self) {
        self.reload.notify_one();
    }

    /// The registrar, once the supervisor has started: what setup's link step registers with.
    pub fn registrar(&self) -> Option<std::sync::Arc<Registrar>> {
        self.registrar.lock().unwrap().clone()
    }

    /// A supervisor already keeping `specs`.
    #[cfg(test)]
    pub fn start(specs: Vec<ChildSpec>, policy: Policy) -> Self {
        let s = Self::new(policy);
        for spec in specs {
            s.add(spec);
        }
        s
    }

    /// List `name` as waiting for something, without starting it.
    pub fn pending(&self, name: &str, reason: &str) {
        let mut status = ChildStatus::new(name);
        status.state = State::Pending;
        status.reason = Some(reason.to_string());
        self.children.lock().unwrap().push(Kept { status: Arc::new(Mutex::new(status)), ctl: None, keeper: None });
    }

    /// Start keeping `spec`: a child listed as pending under its name, or a new one. ⚠ The API only once who serves and the way
    /// are said ([`Serving::started`], [`Supervisor::set_way`]): its first start can already be on another port (#1642).
    pub fn add(&self, spec: ChildSpec) {
        let mut children = self.children.lock().unwrap();
        let index = match children.iter().position(|k| k.status.lock().unwrap().name == spec.name) {
            Some(i) => i,
            None => {
                children.push(Kept { status: Arc::new(Mutex::new(ChildStatus::new(&spec.name))), ctl: None, keeper: None });
                children.len() - 1
            }
        };
        let kept = &mut children[index];
        let (tx, rx) = mpsc::channel(4);
        let api = (spec.name == API_CHILD).then(|| self.api_watch.clone());
        let (serving, way) = (self.serving.clone(), self.way.clone());
        let moves = api.is_some().then(|| -> Moves {
            Box::new(move |port, secret| {
                serving.moved(port, secret);
                if let Some(way) = way.lock().unwrap().as_ref() {
                    way.send_to(port, secret);
                }
            })
        });
        kept.keeper = Some(tokio::spawn(keep(spec, kept.status.clone(), rx, self.policy, api, moves)));
        kept.ctl = Some(tx);
    }

    /// Keep `task`, an ingress, so a stop closes it before anything else.
    pub fn add_ingress(&self, task: tokio::task::JoinHandle<()>) {
        self.ingresses.lock().unwrap().push(task);
    }

    /// Keep `task`, a service the children use, so a stop ends it after them.
    pub fn add_service(&self, task: tokio::task::JoinHandle<()>) {
        self.services.lock().unwrap().push(task);
    }

    /// Where this round's ingresses keep the connections they accept, which a stop ends.
    pub fn connections(&self) -> crate::ingress::Connections {
        self.connections.clone()
    }

    /// What the status says about the front: its port, socket, names and console. Never its secret.
    pub fn set_front_info(&self, info: serde_json::Value) {
        *self.front.lock().unwrap() = info;
    }

    /// The LAN identity the ingress serves, so a rotation can be announced and reported.
    pub fn set_lan(&self, lan: std::sync::Arc<Mutex<crate::certs::LanIdentity>>) {
        *self.lan.lock().unwrap() = Some(lan);
    }

    /// Announce a rotation of the LAN CA, `lead_secs` ahead (a week when absent).
    pub fn rotate_ca(&self, lead_secs: Option<i64>) -> Response {
        let Some(lan) = self.lan.lock().unwrap().clone() else {
            return Response::error("the LAN ingress is not open: there is no LAN CA to rotate");
        };
        let lead = match lead_secs {
            None => crate::certs::ROTATION_LEAD,
            Some(s) if s >= 0 => time::Duration::seconds(s),
            Some(_) => return Response::error("--in is a number of seconds, not negative"),
        };
        let mut id = lan.lock().unwrap_or_else(|p| p.into_inner());
        match id.announce_rotation(time::OffsetDateTime::now_utc(), lead) {
            Ok(r) => Response::status(serde_json::to_value(&r).unwrap_or_default()),
            Err(e) => Response::error(format!("{e:#}")),
        }
    }

    pub fn set_registrar(&self, registrar: std::sync::Arc<Registrar>) {
        *self.registrar.lock().unwrap() = Some(registrar);
    }

    pub fn uplink_status(&self) -> crate::uplink::Status {
        self.uplink.clone()
    }

    pub fn releases_status(&self) -> crate::uplink::Status {
        self.releases.clone()
    }

    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn night_restart_status(&self) -> crate::uplink::Status {
        self.night_restart.clone()
    }

    pub fn database_status(&self) -> crate::uplink::Status {
        self.database.clone()
    }

    /// #370: stop everything as a service stop does, and start again in place (`serve` returns
    /// [`crate::night_restart::REEXEC`]).
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn request_reexec(&self) {
        self.reexec.notify_one();
    }

    /// FR-20.55: keep a licence an operator imported, for this master, as one from global is kept.
    pub fn import_licence(&self, jws: &str) -> Response {
        let Some(registrar) = self.registrar.lock().unwrap().clone() else {
            return Response::error("this server takes a licence once it has started");
        };
        let kept = crate::front::node_id(&registrar.data).and_then(|node| crate::licence::keep(&registrar.data, jws, &node));
        match kept {
            Ok(k) => {
                tracing::info!(org = %k.licence.org, plan = %k.licence.plan, paid_through = %k.licence.paid_through, "a licence was imported");
                Response::status(serde_json::to_value(&k).unwrap_or_default())
            }
            Err(e) => Response::error(format!("{e:#}")),
        }
    }

    /// #1062: what this process runs, as the update state names versions, and where that state is.
    pub fn set_home(&self, version: String, root: Option<crate::install::Root>) {
        // B44: the word `underWatch` ends at the clean time the update helper confirms by.
        if let Some(r) = &root {
            let tuning = crate::helper::Tuning::load(r);
            let mut w = self.api_watch.lock().unwrap();
            w.set_clean_secs(tuning.clean_secs);
            // B44: and a start after an asked stop is given the helper's down rule.
            w.set_start_secs(tuning.down_secs);
            w.set_rules(tuning);
        }
        self.serving.set_home(&version);
        *self.home.lock().unwrap() = Some((version, root));
    }

    pub fn set_beside(&self, beside: crate::switch_asks::Beside) {
        *self.beside.lock().unwrap() = Some(beside);
    }

    pub fn set_updates(&self, updates: std::sync::Arc<crate::updates::Updates>) {
        *self.updates.lock().unwrap() = Some(updates);
    }

    /// The API's control socket and its secret, once the API is started.
    pub fn api_control(&self) -> Option<(PathBuf, String)> {
        self.serving.control()
    }

    /// Which API serves: read at the moment of use, never kept ([`Serving`]).
    pub fn serving(&self) -> Arc<Serving> {
        self.serving.clone()
    }

    /// An API that serves behind this control socket.
    #[cfg(test)]
    pub fn set_api_control(&self, socket: PathBuf, secret: String) {
        self.serving.started(Api::double("", socket, secret));
    }

    /// The watch's numbers, below the least the helper's tuning allows, and a sleep of the machine. Asked by `by_handover_pipe`, which macOS has not.
    #[cfg(all(test, not(target_os = "macos")))]
    pub fn watch_by(&self, rules: crate::helper::Tuning, sleeps: u64) {
        let mut w = self.api_watch.lock().unwrap();
        w.set_rules(rules);
        w.sleeps(sleeps);
    }

    /// The clean time, below the least the helper's tuning allows.
    #[cfg(test)]
    pub fn set_clean_secs(&self, secs: u64) {
        self.api_watch.lock().unwrap().set_clean_secs(secs);
    }

    /// Order the keeper of `name` to end, as a stop does, with `name` still listed; and wait until it has, or not.
    #[cfg(test)]
    pub async fn end_keeper(&self, name: &str, wait: bool) {
        let ctl = self.children.lock().unwrap().iter().find(|k| k.status.lock().unwrap().name == name).and_then(|k| k.ctl.clone()).unwrap();
        assert!(ctl.send(Ctl::Shutdown).await.is_ok());
        if wait {
            ctl.closed().await;
        }
    }

    /// The API that serves, when its process holds its contract steps ([`crate::migration_hold::run`]).
    /// ⚠ Its start is read first: a switch says who serves before it counts the start, so a start never goes with the
    /// API before it.
    pub fn held_api(&self) -> Option<crate::migration_hold::Held> {
        let start = self.starts(API_CHILD)?;
        let api = self.serving.api().filter(|a| a.held)?;
        Some(crate::migration_hold::Held { version: api.version, start, socket: api.front.socket, secret: api.front.secret })
    }

    fn error_answers(&self) -> serde_json::Value {
        let mut said = self.way.lock().unwrap().as_ref().map_or(serde_json::Value::Null, |w| w.error_answers());
        if said.is_object() {
            said["exits"] = self.api_watch.lock().unwrap().exits.into();
        }
        said
    }

    /// How many times the child `name` has started in this round, the first one included (#980: what
    /// tells one start of the API from the next).
    pub fn starts(&self, name: &str) -> Option<u32> {
        self.children.lock().unwrap().iter().find_map(|k| {
            let s = k.status.lock().unwrap();
            (s.name == name).then_some(s.starts)
        })
    }

    /// The status, with the API's own account of itself (schedulers, a receipt in flight, open POS
    /// sessions) when it can give one within 2 s.
    pub async fn status_with_api(&self) -> serde_json::Value {
        let Some((socket, secret)) = self.api_control() else { return self.status() };
        let ticket = {
            let mut w = self.api_watch.lock().unwrap();
            let now = w.now();
            w.look_ticket(now)
        };
        let asked = Instant::now();
        let answer = crate::control::call(&socket, &secret, "GET", "/status", LOOK_WAITS).await;
        let look = Look::of(&answer, asked.elapsed());
        // B44: every ask counts as a look of the watch, so the helper's do not double the supervisor's,
        // and once it is clean these asks are the only ones. Counted before the status is read, so
        // `apiWatch` says what this very ask saw.
        {
            let mut w = self.api_watch.lock().unwrap();
            let now = w.now();
            w.looked_since(ticket, now, look);
        }
        let mut status = self.status();
        status["api"] = match answer {
            Ok((200, body)) => serde_json::from_str(&body).unwrap_or(serde_json::Value::Null),
            Ok((code, _)) => serde_json::json!({ "error": format!("its control socket answered {code}") }),
            Err(e) => serde_json::json!({ "error": format!("{e:#}") }),
        };
        status
    }

    /// B52: what the status says of the standby: the one there, the last one's end, or why none was started.
    fn standby_report(&self) -> Option<crate::standby::Report> {
        let slot = self.standby.lock().unwrap();
        slot.refused.clone().or_else(|| slot.handle.as_ref().map(|h| h.report()))
    }

    /// B52: what the status says of the last handover ([`Supervisor::hand_over`]).
    fn handover_report(&self) -> Option<crate::handover::Report> {
        let slot = self.standby.lock().unwrap();
        slot.handover.as_ref().map(|r| r.lock().unwrap_or_else(|p| p.into_inner()).clone())
    }

    pub fn status(&self) -> serde_json::Value {
        let children: Vec<_> = self.children.lock().unwrap().iter().map(|k| k.status.lock().unwrap().json()).collect();
        serde_json::json!({
            "service": "lgr-server",
            "version": env!("CARGO_PKG_VERSION"),
            // FR-20 plan F.4.4: a test build trusts licence keys named at run time.
            "testKeys": crate::build_kind::test_keys(),
            "pid": std::process::id(),
            "uptimeSecs": self.started.elapsed().as_secs(),
            "front": self.front_now(),
            "registration": self.registrar.lock().unwrap().as_ref().and_then(|r| crate::register::current(&r.data)),
            "uplink": self.uplink.lock().unwrap().clone(),
            // #785: the mirror pump's running totals for this process (pages built, acked, resent).
            "replicationPump": crate::replication::PAGES.json(),
            // FR-20.15: whether the oplog keeps its thirty days, and why not (`oplog_retention.rs`).
            "oplogRetention": crate::oplog_retention::status(),
            "desktopReleases": self.releases.lock().unwrap().clone(),
            "children": children,
            "licences": self.registrar.lock().unwrap().as_ref().map(|r| crate::licence::list(&r.data)),
            "update": self.updates.lock().unwrap().as_ref().map(|u| u.status.lock().unwrap_or_else(|p| p.into_inner()).clone()),
            "nightRestart": self.night_restart.lock().unwrap().clone(),
            // FR-20.146 (row 86): it knows the restart that follows a handover: the helper hands over only under this word.
            crate::updates::RESTART_THAT_FOLLOWS: true,
            // FR-20 P1-2: mongod's version, what its data is compatible with, and where the raise stands.
            // ⚠ The update helper reads `compatibility` here before it switches to another release.
            "database": self.database.lock().unwrap().clone(),
            // #1062: the version of the home that runs, which the update helper confirms an update by
            // (never `version`, the binary's: a bundle is one binary and its home says which version
            // it is), and the version the update state points the service at when that is another:
            // installed by a package that restarted nothing, and run from the service's next start.
            "homeVersion": self.home.lock().unwrap().as_ref().map(|(v, _)| v.clone()),
            // B52: the version whose API serves, the home's own until a handover makes them two. Null before the round's
            // first API is started. ⚠ Whether it serves now is `api.ok`.
            "apiVersion": self.serving.api().map(|a| a.version),
            // FR-20.140: the update window it is now, by the day that began on; null outside one.
            "updateWindow": self.beside.lock().unwrap().as_ref().and_then(crate::switch_asks::Beside::window_now),
            "waitsForRestart": self.home.lock().unwrap().as_ref().and_then(|(home, root)| waits_for_restart(root.as_ref().and_then(|r| crate::install::UpdateState::load(r).ok()).as_ref(), &self.serving.version(), home)),
            // B52: the API that stands by beside the one that serves, or why the last did not. Null: none was asked for.
            "standby": self.standby_report(),
            // FR-20.127: the handover to it, step by step, and why the last was called off. Null: none was asked for.
            "handover": self.handover_report(),
            // B52 (row 83): the requests on their way to the API and not answered yet, and how long the longest is. Null
            // with no ingress.
            "onTheWay": self.way.lock().unwrap().as_ref().map(|w| serde_json::json!({ "count": w.on_the_way(), "longestMs": w.longest_on_the_way().map(|t| t.as_millis() as u64) })),
            // FR-20.140: the errors among the answers of the version handed over to, beside those of the version before
            // ([`crate::ingress::Way::error_answers`]), and how often its API ended by itself.
            "errorAnswers": self.error_answers(),
            // #356: another machine claiming this server's LAN address (null off Linux).
            "addressCheck": crate::arp::status(),
            // B44: the API's exits and time not served since the switch, and whether the version that
            // runs is still under watch ([`ApiWatch::json`]). Null with no control socket to ask.
            "apiWatch": self.serving.api().is_some().then(|| { let mut w = self.api_watch.lock().unwrap(); let now = w.now(); w.json(now) }),
        })
    }

    /// The front as it is now: the LAN CA read live, so a switch or an announcement shows at once.
    fn front_now(&self) -> serde_json::Value {
        let mut front = self.front.lock().unwrap().clone();
        if let (Some(obj), Some(api)) = (front.as_object_mut(), self.serving.api()) {
            obj.insert("apiPort".into(), api.front.port.into());
            obj.insert("controlSocket".into(), serde_json::json!(api.front.socket));
        }
        let lan = self.lan.lock().unwrap().clone();
        if let (Some(lan), Some(obj)) = (lan, front.get_mut("lan").and_then(|l| l.as_object_mut())) {
            let id = lan.lock().unwrap_or_else(|p| p.into_inner());
            obj.insert("caFingerprint".into(), id.fingerprint.clone().into());
            obj.insert("names".into(), serde_json::json!(id.names));
            obj.insert("rotation".into(), id.next.as_ref().map(|n| serde_json::to_value(&n.rotation).unwrap_or_default()).unwrap_or_default());
        }
        front
    }

    pub async fn restart(&self, name: &str) -> Response {
        if name == API_CHILD && self.standby.lock().unwrap().hands_over() {
            return Response::error("another version's API is taking over from it: ask again in a minute");
        }
        // The sender is cloned out: the lock is never held across an await.
        let found = self.children.lock().unwrap().iter().find(|k| k.status.lock().unwrap().name == name).map(|k| k.ctl.clone());
        match found {
            None => Response::error(format!("no child called {name}")),
            Some(None) => Response::error(format!("{name} has not started yet")),
            Some(Some(tx)) => match tx.send(Ctl::Restart).await {
                Ok(()) => Response::ok(),
                Err(_) => Response::error(format!("{name} is shutting down")),
            },
        }
    }

    /// B52: the way every ingress sends its requests to the API by, whose count the status says.
    pub fn set_way(&self, way: Arc<crate::ingress::Way>) {
        *self.way.lock().unwrap() = Some(way);
    }

    /// B52: from here on `taken` is the API: the design's step 11, and the one call the handover makes at the switch. What
    /// it needs and leaves is in the block's contract:
    /// - before it: the API before is stopped and its keeper told not to start it again, and `taken` said that it serves;
    /// - `spec` is [`Taken::spec_to_keep`](crate::standby::Taken::spec_to_keep), asked once the attempt is marked and
    ///   before anything is held, since only that ask can fail for the version's files;
    /// - after it: the ways' hold is still on, and is the caller's to end.
    ///
    /// All of it is the keeper's to do, in this order: it ends whatever it still has of the API before; says who serves, for
    /// every ask, watch and word of the supervisor, and where the ingresses send; then keeps this process, starts it again
    /// by `spec` as any API, and counts its exits from none. An API that dies between is found dead by its keeper, and
    /// started again. An error only while the server stops: `taken`'s process is ended then, and who serves is as it was
    /// before the call. ⚠ Not to be dropped half-way.
    pub async fn switch_to(&self, taken: crate::standby::Taken, mut spec: ChildSpec) -> Result<(), String> {
        let stopping = || "this server is stopping".to_string();
        let keeper = self.children.lock().unwrap().iter().find(|k| k.status.lock().unwrap().name == API_CHILD).and_then(|k| k.ctl.clone());
        let keeper = keeper.ok_or_else(stopping)?;
        let state = self.update_state();
        let mut api = Api::of(&taken.front, &spec.env, state.as_ref());
        // Row 87: judged again here, by its own version alone.
        crate::migration_hold::hold_until_settled(&mut spec.env, state.as_ref());
        // The process that runs now stood by, and every standby holds them.
        api.held = true;
        let (version, paths) = (api.version.clone(), taken.paths().clone());
        let (running, front, before) = taken.adopt();
        let port = front.port;
        let (serving, way) = (self.serving.clone(), self.way.lock().unwrap().clone());
        let another = self.home.lock().unwrap().as_ref().is_none_or(|(home, _)| *home != version);
        let serves = Box::new(move || {
            serving.handed_over(api, paths);
            if let Some(way) = way {
                way.send_to(front.port, &front.secret);
                way.handed_over(another);
            }
        });
        let (kept, is_kept) = tokio::sync::oneshot::channel();
        if let Err(mpsc::error::SendError(Ctl::Adopt(back))) = keeper.send(Ctl::Adopt(Box::new(Adopted { running, spec, serves, kept, another, _before: before }))).await {
            back.running.kill().await;
        }
        is_kept.await.map_err(|_| stopping())?;
        self.look_again.notify_one();
        tracing::info!(%version, port, "another version's API serves: every ingress and every ask goes to it");
        Ok(())
    }

    /// B52: start another version's API beside the one that serves (`standby.rs`). Refused, with the reason in the
    /// status too, while the API does not run, with too little memory for a second one, or while one is there.
    pub fn start_standby(&self, plan: &crate::standby::Plan) -> Result<(), String> {
        self.start_standby_by(plan, Default::default(), |pid| (crate::preflight::free_ram(), crate::preflight::used_by(pid)))
    }

    /// [`Supervisor::start_standby`], with its limits and what reads the memory (free, and the process's) passed in.
    pub(crate) fn start_standby_by(&self, plan: &crate::standby::Plan, limits: crate::standby::Limits, memory: impl Fn(u32) -> (Option<u64>, Option<u64>)) -> Result<(), String> {
        // Beside the API that serves now, whoever asks: the two socket names take turns, and one that names the first API
        // of the round after a handover would have the standby take the socket of the one that serves.
        let serving = self.serving.api().map_or_else(|| plan.serving.clone(), |a| a.front);
        let plan = &crate::standby::Plan { serving, ..plan.clone() };
        let mut slot = self.standby.lock().unwrap();
        if slot.closed {
            return Err("this server is stopping".into());
        }
        if slot.handle.as_ref().is_some_and(|h| !h.over()) {
            return Err("another version's API stands by already".into());
        }
        if slot.hands_over() {
            return Err("a handover runs".into());
        }
        let attempt = |why: String| (crate::standby::Fault::Attempt, why);
        // In a way back the API may have exited: there is one less to have room for, not one more.
        let alone = plan.steps == crate::standby::StepsFor::WayBack && self.child_now(API_CHILD).is_some_and(|(runs, _)| !runs);
        let room = if alone { Ok(()) } else { self.room_beside(memory) };
        let started = room.map_err(attempt).and_then(|()| crate::standby::Handle::start(plan, limits));
        match started {
            Ok(handle) => {
                (slot.handle, slot.refused) = (Some(handle), None);
                Ok(())
            }
            Err((fault, why)) => {
                tracing::warn!(version = %plan.version, %why, "no API stands by");
                slot.refused = Some(crate::standby::Report::refused(&plan.version, fault, &why));
                Err(why)
            }
        }
    }

    /// Whether the memory lets another version's API start beside the one that runs, and if not why.
    fn room_beside(&self, memory: impl Fn(u32) -> (Option<u64>, Option<u64>)) -> Result<(), String> {
        let pid = self.children.lock().unwrap().iter().find_map(|k| {
            let s = k.status.lock().unwrap();
            (s.name == API_CHILD && s.state == State::Running).then_some(s.pid).flatten()
        });
        let (free, api) = memory(pid.ok_or("the API does not run")?);
        crate::standby::enough_memory(free, api)
    }

    /// [`crate::switch_asks::Beside::a_window_ago`].
    pub fn a_window_ago(&self) -> Option<Duration> {
        self.beside.lock().unwrap().as_ref().and_then(crate::switch_asks::Beside::a_window_ago)
    }

    /// [`crate::switch_asks::Beside::past_a_backup`].
    pub fn past_a_backup(&self) -> Option<Duration> {
        self.beside.lock().unwrap().as_ref().and_then(crate::switch_asks::Beside::past_a_backup)
    }

    /// FR-20.137: what the handover's gate asks of this machine. `None`, one gate, is a supervisor's from before
    /// [`crate::updates::RESTART_THAT_FOLLOWS`].
    pub fn second_api(&self) -> Option<Result<(), String>> {
        Some(self.room_beside(|pid| (crate::preflight::free_ram(), crate::preflight::used_by(pid))))
    }

    /// Whether automatic updates are on; not where their settings are wrong, or this server is not registered.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn updates_by_itself(&self) -> bool {
        self.updates.lock().unwrap().as_ref().is_some_and(|u| u.settings.auto)
    }

    /// FR-20.127: [`Supervisor::start_standby`] for a handover: none begins while a move of an organization is in work.
    /// Asked by the update helper alone (`switch_asks.rs`).
    pub async fn stand_by(&self, plan: &crate::standby::Plan) -> Result<(), crate::handover::CalledOff> {
        match crate::handover::no_move_in_work(self).await {
            // A way back from an API that does not answer: nothing can be waited for (FR-20.140).
            Err(off) if plan.steps == crate::standby::StepsFor::WayBack && off.held.is_empty() => {}
            said => said?,
        }
        self.start_standby(plan).map_err(crate::handover::CalledOff::attempt)
    }

    /// FR-20.127: hand over to the API that stands by, or call it off (`handover.rs`). ⚠ In a task of its own: whoever asks
    /// may go, and it goes on to its end. Only a stop of this server ends it sooner. The attempt is marked before, and
    /// the mark stands until the helper has moved the service's pointer after it.
    /// Asked by the update helper alone (`switch_asks.rs`).
    pub async fn hand_over(self: &Arc<Self>, limits: crate::handover::Limits) -> Result<(), crate::handover::CalledOff> {
        use crate::handover::{run_and_say, CalledOff, Report};
        let (told, end) = tokio::sync::oneshot::channel();
        let to = {
            let mut slot = self.standby.lock().unwrap();
            if slot.closed {
                return Err(CalledOff::attempt("this server is stopping"));
            }
            if slot.hands_over() {
                return Err(CalledOff::attempt("a handover runs already"));
            }
            let (version, take) = match &slot.handle {
                Some(h) if h.report().state == "proven" => (h.report().version, h.take()),
                _ => return Err(CalledOff::attempt("no other version's API stands by, proven")),
            };
            let report = Arc::new(Mutex::new(Report::begins(&version)));
            slot.handover = Some(report.clone());
            let (sup, to) = (self.clone(), version.clone());
            slot.handing = Some(tokio::spawn(async move {
                let _ = told.send(run_and_say(sup, version, take, report, limits).await);
            }));
            to
        };
        // Lost only with its task, which `shutdown` cuts, and never while it switches. Who serves decides all the same.
        end.await.unwrap_or_else(|_| if self.serving.version() == to { Ok(()) } else { Err(CalledOff::attempt("this server is stopping")) })
    }

    /// B52: stop the child `name`, and have its keeper wait until the answer is let go or another is given to it. An API at
    /// work is not stopped: `Err` says what it does. `grace` is its time while nothing fiscal is seen
    /// ([`child::StopGrace::in_a_handover`]). `None` while the server stops.
    pub async fn halt(&self, name: &str, grace: Duration, past: crate::handover::Past) -> Option<Result<Halted, Vec<serde_json::Value>>> {
        let ctl = self.children.lock().unwrap().iter().find(|k| k.status.lock().unwrap().name == name).and_then(|k| k.ctl.clone())?;
        let ((stopped, is_stopped), (hold, let_go)) = (tokio::sync::oneshot::channel(), tokio::sync::oneshot::channel());
        ctl.send(Ctl::Halt(Halt { grace, past, stopped, let_go })).await.ok()?;
        Some(is_stopped.await.ok()?.map(|()| Halted { _let_go: hold }))
    }

    /// Whether the process of the child `name` runs now, and which of its starts it is.
    pub fn child_now(&self, name: &str) -> Option<(bool, u32)> {
        self.children.lock().unwrap().iter().find_map(|k| {
            let s = k.status.lock().unwrap();
            (s.name == name).then_some((s.state == State::Running, s.starts))
        })
    }

    pub fn way(&self) -> Option<Arc<crate::ingress::Way>> {
        self.way.lock().unwrap().clone()
    }

    /// The update helper's state as it is now; `None` with no versioned install.
    pub fn update_state(&self) -> Option<anyhow::Result<crate::install::UpdateState>> {
        self.home.lock().unwrap().as_ref().and_then(|(_, root)| root.as_ref().map(crate::install::UpdateState::load))
    }

    /// Stop every child, the last started first, each fully before the next: the API stops while
    /// its database still answers, and mongod stops last and cleanly (FR-20.23). Stopping them all
    /// at once let mongod go first, under the API's last writes.
    pub async fn shutdown(&self) {
        // The ways in close first: nothing new arrives while the API finishes what it has.
        let ingresses: Vec<_> = std::mem::take(&mut *self.ingresses.lock().unwrap());
        if !ingresses.is_empty() {
            for i in &ingresses {
                i.abort();
            }
            tracing::info!(count = ingresses.len(), "closed the ingresses");
        }
        // B52: then the API that stands by, at once: it serves nobody, and the database must not stop under it.
        let (standby, handing, handover) = {
            let mut slot = self.standby.lock().unwrap();
            slot.closed = true;
            (slot.handle.take(), slot.handing.take(), slot.handover.clone())
        };
        // A handover first, wherever it is: what it holds is let go, the new API to its end below. ⚠ But one that switches
        // goes to its end, a moment: cut there, it would say that it failed while its API serves.
        if let Some(handing) = handing {
            if handover.is_none_or(|h| crate::handover::stops(&h)) {
                handing.abort();
            }
            let _ = handing.await;
        }
        if let Some(standby) = standby {
            standby.kill().await;
        }
        let kept: Vec<Kept> = std::mem::take(&mut *self.children.lock().unwrap());
        for k in kept.into_iter().rev() {
            if let Some(tx) = &k.ctl {
                let _ = tx.send(Ctl::Shutdown).await;
            }
            if let Some(keeper) = k.keeper {
                let _ = keeper.await;
            }
        }
        // Nothing answers behind them now. A client that kept one alive reaches the next round
        // instead of this one's console and token (FR-20.18).
        self.connections.close();
        // Last: the API may still need the egress while it finishes what it was doing.
        for s in std::mem::take(&mut *self.services.lock().unwrap()) {
            s.abort();
        }
    }

    /// Answer the control channel until a `stop` request, `shutdown`, or a startup that gives up
    /// with an exit code. Returns the code the supervisor exits with.
    pub async fn serve(
        &self,
        mut calls: mpsc::Receiver<Call>,
        shutdown: impl std::future::Future<Output = ()>,
        starting: &mut tokio::task::JoinHandle<Result<(), i32>>,
    ) -> i32 {
        tokio::pin!(shutdown);
        let mut started = false;
        loop {
            tokio::select! {
                call = calls.recv() => {
                    let Some((request, reply)) = call else { return 0 };
                    match request {
                        Request::Status => { let _ = reply.send(Response::status(self.status_with_api().await)); }
                        Request::Restart { child } => { let _ = reply.send(self.restart(&child).await); }
                        Request::CaRotate { lead_secs } => { let _ = reply.send(self.rotate_ca(lead_secs)); }
                        // Network calls, so off this loop: a stop or a status never waits behind one.
                        Request::Register { server, code, enrollment_key, link_level, name } => {
                            let registrar = self.registrar.lock().unwrap().clone();
                            match (registrar, crate::register::Credential::from_parts(code, enrollment_key)) {
                                (None, _) => { let _ = reply.send(Response::error("this server registers once it has started")); }
                                (Some(_), Err(e)) => { let _ = reply.send(Response::error(format!("{e:#}"))); }
                                (Some(r), Ok(credential)) => {
                                    tokio::spawn(async move {
                                        let ask = crate::register::Ask { server, credential, link_level, name };
                                        let answer = match crate::register::register(&r.data, &r.client, &ask).await {
                                            Ok(done) => {
                                                r.wake.notify_waiters();
                                                Response::status(serde_json::to_value(done).unwrap_or_default())
                                            }
                                            Err(e) => Response::error(format!("{e:#}")),
                                        };
                                        let _ = reply.send(answer);
                                    });
                                }
                            }
                        }
                        Request::LicenceImport { jws } => { let _ = reply.send(self.import_licence(&jws)); }
                        // FR-20.20: the API backs every home org up, which can take minutes: off this loop.
                        Request::BackupNow { by_hand } => {
                            match self.api_control() {
                                None => { let _ = reply.send(Response::error("the API is not running: no backup can be taken")); }
                                Some((socket, secret)) => {
                                    let ask = if by_hand { "/backup?byHand=1" } else { "/backup" };
                                    tokio::spawn(async move {
                                        let answer = match crate::control::call(&socket, &secret, "POST", ask, Duration::from_secs(2 * 3600)).await {
                                            Ok((code, body)) => backup_answer(code, &body),
                                            // A wait that is over says only the system's word for it.
                                            Err(e) => Response::error(format!("the API did not say how the backup went: {e:#}")),
                                        };
                                        let _ = reply.send(answer);
                                    });
                                }
                            }
                        }
                        // #1799: old backups may give way for it, each removal waited for: off this loop.
                        Request::UpdateRoom { peak, stays } => {
                            match self.api_control() {
                                None => { let _ = reply.send(Response::error("the API is not running: it cannot say how much room there is")); }
                                Some((socket, secret)) => {
                                    tokio::spawn(async move {
                                        let answer = match crate::control::call(&socket, &secret, "POST", &format!("/backup/room?peak={peak}&stays={stays}"), Duration::from_secs(110)).await {
                                            Ok((200, body)) => Response::status(serde_json::from_str(&body).unwrap_or_default()),
                                            Ok((code, _)) => Response::error(format!("the API does not say how much room there is ({code})")),
                                            Err(e) => Response::error(format!("{e:#}")),
                                        };
                                        let _ = reply.send(answer);
                                    });
                                }
                            }
                        }
                        // FR-20.152: the API's word on an ask, which the helper then marks: off this loop too.
                        Request::TakeUpWayBack { ask } => {
                            let api = self.api_control();
                            tokio::spawn(async move {
                                let _ = reply.send(crate::way_back_page::take_up(api, &ask).await);
                            });
                        }
                        // A network call (a node token) and the API's status: off this loop too.
                        Request::UpdateContext => {
                            let updates = self.updates.lock().unwrap().clone();
                            let (api, second) = (self.api_control(), self.second_api());
                            match updates {
                                Some(u) => {
                                    tokio::spawn(async move {
                                        let _ = reply.send(u.context(api, second).await);
                                    });
                                }
                                None => { let _ = reply.send(Response::error("this server takes no updates until it is registered and started")); }
                            }
                        }
                        // #1069: the gate alone, with no network call. The API's status may take two
                        // seconds: off this loop as well.
                        // FR-20.138: a task of its own each, since a handover may take a minute.
                        Request::StandBy | Request::HandOver => {
                            crate::switch_asks::asked(self.beside.lock().unwrap().clone(), request == Request::HandOver, reply);
                        }
                        Request::UpdateGate => {
                            let updates = self.updates.lock().unwrap().clone();
                            let (api, second) = (self.api_control(), self.second_api());
                            match updates {
                                Some(u) => {
                                    tokio::spawn(async move {
                                        let _ = reply.send(u.gate_answer(api, second).await);
                                    });
                                }
                                None => { let _ = reply.send(Response::error("this server takes no updates until it is registered and started")); }
                            }
                        }
                        Request::Stop => {
                            let _ = reply.send(Response::ok());
                            return 0;
                        }
                        // `setup reset` (FR-20.18): start again, so the console opens.
                        Request::Reload => {
                            let _ = reply.send(Response::ok());
                            tracing::info!("asked to start again: stopping everything, then starting with the configuration as it is now");
                            return RELOAD;
                        }
                    }
                }
                _ = self.reload.notified() => {
                    tracing::info!("setup changed a setting: stopping everything, then starting with it");
                    return RELOAD;
                }
                _ = &mut shutdown => return 0,
                // #370: a library was replaced, and it is the night to take it.
                _ = self.reexec.notified() => return crate::night_restart::REEXEC,
                done = &mut *starting, if !started => {
                    started = true;
                    if let Ok(Err(code)) = done {
                        tracing::error!(code, "startup gave up");
                        return code;
                    }
                }
            }
        }
    }
}

/// The whole supervisor until stopped: bind the control channel, run `start` (which adds the
/// children, in order), answer requests, then take everything down. Returns the exit code.
pub async fn run<F, Fut>(endpoint: String, policy: Policy, shutdown: impl std::future::Future<Output = ()>, start: F) -> i32
where
    F: FnOnce(Arc<Supervisor>) -> Fut,
    Fut: std::future::Future<Output = Result<(), i32>> + Send + 'static,
{
    let (calls_tx, calls_rx) = mpsc::channel::<Call>(16);
    // Bind the control channel first: a second supervisor (or a squatter) stops here, before it
    // starts children that would fight the first one's for the port and the database.
    //
    // ⚠ Tried for a few seconds, not once. After a reload (FR-20.18) the previous round's listener is
    // gone, but on Windows a pipe instance a client still has open (a `status` mid-answer) keeps the
    // name taken until that client lets go, and `first_pipe_instance` refuses until then.
    let mut attempt = 0;
    let listening = loop {
        let listening = {
            let (endpoint, calls_tx) = (endpoint.clone(), calls_tx.clone());
            tokio::spawn(async move { ipc::serve(&endpoint, calls_tx).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        if !listening.is_finished() {
            break listening;
        }
        let err = listening.await.map(|r| r.err()).ok().flatten();
        attempt += 1;
        if attempt >= 10 {
            tracing::error!(?err, %endpoint, "control channel unavailable: is another supervisor running?");
            return crate::backoff::EXIT_REFUSED;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    drop(calls_tx);
    let supervisor = Arc::new(Supervisor::of_process(policy));
    let looking = tokio::spawn(look_at_each_api(supervisor.clone()));
    let mut starting = tokio::spawn(start(supervisor.clone()));
    let mut shutdown = std::pin::pin!(shutdown);
    let mut code = supervisor.serve(calls_rx, shutdown.as_mut(), &mut starting).await;
    starting.abort();
    if code == crate::night_restart::REEXEC || code == RELOAD {
        tracing::info!("stopping, to start again in place");
        // #370: a stop asked for while the children stop (systemd's SIGTERM, a machine going down)
        // wins. Started again into it, the new image would only be killed when the stop times out.
        // The same for setup's restart in this process (FR-20.18).
        let mut down = std::pin::pin!(supervisor.shutdown());
        let mut stop_asked = false;
        loop {
            tokio::select! {
                _ = &mut down => break,
                _ = shutdown.as_mut(), if !stop_asked => stop_asked = true,
            }
        }
        if stop_asked {
            tracing::info!("a stop was asked for while restarting in place: stopping instead");
            code = 0;
        }
    } else {
        tracing::info!("shutting down");
        supervisor.shutdown().await;
    }
    looking.abort();
    listening.abort();
    code
}

/// The API's answer to a backup. One that failed names each organisation and why (`runs`), whatever its code:
/// passed on whole, so that who asked says it in words (#1799).
fn backup_answer(code: u16, body: &str) -> Response {
    let said: Option<serde_json::Value> = serde_json::from_str(body).ok();
    match said {
        Some(said) if code == 200 || said["runs"].is_array() => Response::status(said),
        None if code == 200 => Response::status(serde_json::Value::Null),
        _ => Response::error(format!("the backup failed ({code}): {}", body.chars().take(2000).collect::<String>())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::child::GRACE;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    const FAST: Policy = Policy { initial: Duration::from_millis(50), cap: Duration::from_millis(200), healthy: Duration::from_secs(30) };

    /// The tests that use the process's one [`ApiWatch`] (each round of `run`), one at a time.
    static PROCESS_WATCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// The API's grace with the operator's default wait: 25 s and 15 s to close down.
    const API_GRACE: Duration = crate::config::api_grace(crate::config::API_STOP_WAIT);

    /// B44: the API as the keeper holds it, its long grace kept while fiscal work is in flight.
    fn api_spec() -> ChildSpec {
        let fiscal_grace = crate::config::api_fiscal_grace(crate::config::API_STOP_WAIT);
        let stop = crate::child::Stop::Control { socket: PathBuf::from("nowhere"), secret: "secret".into(), fiscal_grace };
        ChildSpec { name: API_CHILD.into(), program: PathBuf::from("bun"), args: vec![], cwd: std::env::temp_dir(), env: Default::default(), log: None, stop, grace: API_GRACE }
    }

    /// A child that runs `script` in the platform's shell.
    fn shell(name: &str, script: &str) -> ChildSpec {
        let mut env = BTreeMap::new();
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".into(), path);
        }
        if let Ok(root) = std::env::var("SystemRoot") {
            env.insert("SystemRoot".into(), root);
        }
        #[cfg(windows)]
        let (program, args) = (PathBuf::from("cmd.exe"), vec!["/C".to_string(), script.to_string()]);
        #[cfg(unix)]
        let (program, args) = (PathBuf::from("/bin/sh"), vec!["-c".to_string(), script.to_string()]);
        ChildSpec { name: name.into(), program, args, cwd: std::env::temp_dir(), env, log: None, stop: crate::child::Stop::Signal, grace: GRACE }
    }

    /// A child that runs for 30 s and dies of an ordinary stop signal: this test binary, re-run as
    /// [`child_sleeps`]. ⚠ Not `ping`: on Windows it takes Ctrl+Break as "print statistics" and
    /// carries on, so every stop waited out the whole grace.
    fn sleeper(name: &str) -> ChildSpec {
        let mut spec = shell(name, "");
        spec.program = std::env::current_exe().unwrap();
        spec.args = vec!["--exact".into(), "supervisor::tests::child_sleeps".into(), "--ignored".into()];
        spec.env.insert("LGR_SERVER_TEST_SLEEP".into(), "1".into());
        spec
    }

    #[test]
    fn a_backup_that_failed_is_passed_on_with_whose_and_why() {
        let runs = r#"{"ok":false,"runs":[{"slug":"one","status":"failed","reason":"no room"}]}"#;
        let said = backup_answer(500, runs);
        assert!(said.ok && said.status.as_ref().unwrap()["runs"][0]["reason"] == "no room" && said.status.unwrap()["ok"] == false);
        assert!(backup_answer(200, r#"{"ok":true,"runs":[]}"#).ok);
        let broken = backup_answer(500, r#"{"code":"x"}"#);
        assert_eq!((broken.ok, broken.error.as_deref()), (false, Some(r#"the backup failed (500): {"code":"x"}"#)));
        assert!(!backup_answer(502, "no").ok);
    }

    #[test]
    #[ignore = "a child process for the supervisor tests, not a test"]
    fn child_sleeps() {
        if std::env::var_os("LGR_SERVER_TEST_SLEEP").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    async fn wait_for(sup: &Supervisor, mut ok: impl FnMut(&serde_json::Value) -> bool) -> serde_json::Value {
        for _ in 0..200 {
            let s = sup.status();
            if ok(&s) {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("condition not reached: {}", sup.status());
    }

    #[tokio::test]
    async fn a_crashing_child_is_restarted_up_the_ladder() {
        let sup = Supervisor::start(vec![shell("crashy", "exit 3")], FAST);
        let s = wait_for(&sup, |s| s["children"][0]["starts"].as_u64() >= Some(3)).await;
        assert_eq!(s["children"][0]["lastExit"], 3);
        assert!(s["children"][0]["failures"].as_u64().unwrap() >= 2);
        sup.shutdown().await;
    }

    /// B44: the supervisor counts each exit of the API it did not ask for, and its status says them,
    /// with how long ago each was. Another child's exits are not the API's.
    #[tokio::test]
    async fn the_status_counts_the_apis_exits_and_no_other_childs() {
        let sup = Supervisor::start(vec![shell(API_CHILD, "exit 3"), shell("crashy", "exit 3")], FAST);
        assert!(sup.status()["apiWatch"].is_null(), "no control socket to ask: nothing is said, which a reader reads as unknown");
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        let s = wait_for(&sup, |s| s["apiWatch"]["exits"].as_u64() >= Some(3)).await;
        let w = &s["apiWatch"];
        let starts = s["children"][0]["starts"].as_u64().unwrap();
        assert!(w["exits"].as_u64().unwrap() <= starts && w["exits"].as_u64().unwrap() + 1 >= starts, "one exit for each start: {s}");
        assert_eq!(w["exitSecsAgo"].as_array().map(|a| a.len() as u64), w["exits"].as_u64());
        assert_eq!((w["served"].as_bool(), w["underWatch"].as_bool()), (Some(false), Some(true)));
        assert!(w["notServingSecs"].is_null(), "an API that never served is the deadline's, never the down rule's");
        sup.shutdown().await;
    }

    /// FR-20.127: an API is told which of those before it are gone: one whose exit was read, and never one let go before.
    #[tokio::test]
    async fn an_api_is_told_the_names_of_those_known_to_be_gone() {
        let mut spec = sleeper(API_CHILD);
        spec.env.insert(crate::instance::INSTANCE_ENV.into(), String::new());
        let name_of = |running: &child::Running| running.name().unwrap().to_string();
        let ended = child::spawn(&spec).unwrap();
        let first = name_of(&ended);
        assert!(!crate::instance::gone().contains(&first), "it runs");
        ended.kill().await;
        assert!(crate::instance::gone().contains(&first));
        let let_go = child::spawn(&spec).unwrap();
        let second = name_of(&let_go);
        drop(let_go);
        assert!(first != second && !crate::instance::gone().contains(&second), "nobody read its exit");
        // A child of another kind has none.
        assert!(child::spawn(&sleeper("other")).unwrap().name().is_none());
    }

    /// F1 of the review of #1613: an API whose own job ends it runs that job at each start it is given the lease for. So one
    /// that ends by itself soon after its start is not named to the next: its leases lapse.
    #[tokio::test]
    async fn an_api_that_ended_by_itself_soon_after_its_start_is_not_named() {
        let mut spec = shell(API_CHILD, "exit 3");
        spec.env.insert(crate::instance::INSTANCE_ENV.into(), String::new());
        let named = |name: &str| crate::instance::gone().contains(name);
        let mut soon = child::spawn(&spec).unwrap();
        let name = soon.name().unwrap().to_string();
        soon.child.wait().await.unwrap();
        // Nor by a stop that comes after it.
        soon.stop(&spec.stop, spec.grace).await;
        assert!(!named(&name));
        let mut long = child::spawn(&spec).unwrap();
        long.ran_long();
        let name = long.name().unwrap().to_string();
        long.child.wait().await.unwrap();
        drop(long);
        assert!(named(&name), "one that ran long is");
        // And one the supervisor stopped, however soon.
        let mut sleeps = sleeper(API_CHILD);
        sleeps.env.insert(crate::instance::INSTANCE_ENV.into(), String::new());
        let stopped = child::spawn(&sleeps).unwrap();
        let name = stopped.name().unwrap().to_string();
        stopped.stop(&sleeps.stop, sleeps.grace).await;
        assert!(named(&name));
    }

    #[tokio::test]
    async fn an_api_that_crashes_again_and_again_is_never_named_to_the_next() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let script = "echo %LGR_API_INSTANCE%;%LGR_API_GONE%.>>starts.txt& exit 3";
        #[cfg(unix)]
        let script = "echo \"$LGR_API_INSTANCE;$LGR_API_GONE.\" >> starts.txt; exit 3";
        let mut spec = shell(API_CHILD, script);
        spec.cwd = dir.path().to_path_buf();
        spec.env.insert(crate::instance::INSTANCE_ENV.into(), String::new());
        let sup = Supervisor::start(vec![spec], FAST);
        wait_for(&sup, |s| s["children"][0]["starts"].as_u64() >= Some(4)).await;
        sup.shutdown().await;
        let starts = std::fs::read_to_string(dir.path().join("starts.txt")).unwrap();
        let starts: Vec<_> = starts.lines().map(|l| l.split_once(';').unwrap()).collect();
        assert!(starts.len() >= 3 && starts.iter().all(|(name, _)| name.len() == 32), "{starts:?}");
        for (name, _) in &starts {
            assert!(starts.iter().all(|(_, gone)| !gone.contains(name)), "{starts:?}");
        }
    }

    /// B44: a restart the supervisor was asked for, and its own stop, are no exits of the API.
    #[tokio::test]
    async fn a_restart_asked_for_is_no_exit() {
        let sup = Supervisor::start(vec![sleeper(API_CHILD)], FAST);
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        let first = wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
        let pid = first["children"][0]["pid"].as_u64().unwrap();
        {
            let mut w = sup.api_watch.lock().unwrap();
            let now = w.now();
            w.looked(now, true);
        }
        assert!(sup.restart(API_CHILD).await.ok);
        let again = wait_for(&sup, |s| s["children"][0]["state"] == "running" && s["children"][0]["pid"].as_u64() != Some(pid)).await;
        assert_eq!(again["apiWatch"]["exits"], 0);
        // B44 (F4): its stop and its start are no time not served until it serves again.
        assert!(again["apiWatch"]["stopAskedSecs"].is_u64(), "the keeper says the stop was asked: {again}");
        {
            let mut w = sup.api_watch.lock().unwrap();
            let now = w.now();
            w.looked(now, false);
        }
        assert!(sup.status()["apiWatch"]["notServingSecs"].is_null(), "{}", sup.status());
        sup.shutdown().await;
    }

    /// B44 (the step-1 review's F4), on a fake clock: a restart of the API the supervisor was asked
    /// for, whose stop waits four minutes for a receipt, counts no time not served and no exit; a
    /// real crash still counts as before, and so does a start after the asked stop that fails.
    #[test]
    fn an_asked_restart_of_four_minutes_counts_nothing_and_a_crash_still_counts() {
        let mut w = ApiWatch::new();
        for at in 0..=100 {
            w.looked(at, true);
        }
        w.asked_to_stop(100, api_spec().longest_grace());
        // The stop waits four minutes, the supervisor asking each second, then the start.
        for at in 101..=350 {
            if at == 340 {
                w.stop_ended(at);
            }
            w.looked(at, false);
            assert!(w.json(at)["notServingSecs"].is_null(), "no time not served at {at} s: {}", w.json(at));
        }
        assert_eq!(w.json(350)["stopAskedSecs"], 250);
        w.looked(351, true);
        let j = w.json(351);
        assert_eq!((j["exits"].as_u64(), j["stopAskedSecs"].is_null(), j["notServingSecs"].is_null()), (Some(0), true, true), "{j}");
        // A real crash counts as before: from its exit.
        w.exited(400);
        assert_eq!(w.json(600)["notServingSecs"], 200);
        w.looked(610, false);
        assert_eq!(w.json(620)["notServingSecs"], 220);
        // A start after an asked stop that fails is an exit, and the time runs from it.
        w.looked(700, true);
        w.asked_to_stop(800, API_GRACE);
        for at in 801..1000 {
            w.looked(at, false);
        }
        w.exited(1000);
        let j = w.json(1100);
        assert_eq!((j["exits"].as_u64(), j["notServingSecs"].as_u64()), (Some(2), Some(100)), "{j}");
        // Time not served before the ask stands still through the stop, and goes on after it.
        let mut w = ApiWatch::new();
        w.looked(0, true);
        w.looked(10, false);
        w.asked_to_stop(50, API_GRACE);
        w.looked(200, false);
        assert_eq!(w.json(300)["notServingSecs"], 40, "as far as the ask");
        w.exited(300);
        assert_eq!(w.json(310)["notServingSecs"], 50, "the 40 s before the ask and the 10 s since the crash");
    }

    /// B44 (the fresh review's 1): an asked restart whose API never serves again (a start that hangs
    /// before it listens, never serving and never exiting) is counted once the pause has run out: the
    /// child's longest stop and the start the down rule gives, 265 s with the defaults, and then FROM
    /// THE ASK, so the helper's three minutes fail it at once. Under watch and once clean alike.
    #[test]
    fn an_asked_restart_that_never_serves_again_is_counted_from_the_ask_after_the_pause() {
        let mut w = ApiWatch::new();
        let bound = w.pause_secs(API_GRACE);
        assert_eq!(bound, 5 + 40 + 40 + 180, "the ask, the grace, the grace after the signal, the down rule");
        for at in 0..=100 {
            w.looked(at, true);
        }
        w.asked_to_stop(100, API_GRACE);
        for at in 101..100 + bound {
            w.looked(at, false);
            assert!(w.json(at)["notServingSecs"].is_null(), "paused at {at} s: {}", w.json(at));
        }
        assert_eq!(w.json(100 + bound - 1)["stopAskedLimitSecs"], bound);
        w.looked(100 + bound, false);
        let j = w.json(100 + bound);
        assert_eq!((j["notServingSecs"].as_u64(), j["stopAskedSecs"].is_null()), (Some(bound), true), "{j}");
        assert_eq!(w.json(100 + bound + 10)["notServingSecs"], bound + 10);
        assert_eq!(w.json(100 + bound + 10)["exits"], 0, "a start that hangs is no exit");
        // The status read alone says it too, under watch.
        let mut w = ApiWatch::new();
        w.looked(0, true);
        w.asked_to_stop(10, API_GRACE);
        assert_eq!(w.json(10 + bound + 5)["notServingSecs"], bound + 5);
        // Once clean the supervisor asks nothing: the ask of another (the helper's, a status) sees it.
        let mut w = ApiWatch::new();
        w.set_clean_secs(10);
        w.looked(0, true);
        w.looked(20, true);
        w.asked_to_stop(30, API_GRACE);
        w.looked(40, false);
        assert!(w.json(10_000)["notServingSecs"].is_null(), "no ask since the pause ran out: nothing seen");
        w.looked(30 + bound + 1, false);
        assert_eq!(w.json(30 + bound + 1)["notServingSecs"], bound + 1);
        // A down rule tuned shorter shortens the pause with it.
        let mut w = ApiWatch::new();
        w.set_start_secs(20);
        assert_eq!(w.pause_secs(API_GRACE), 5 + 40 + 40 + 20);
    }

    /// B44 (the fresh review of #1367, F1): the pause of an asked stop follows the stop's real end. A
    /// fast stop then a start that hangs is counted the down rule's 180 s after the stop's end, not
    /// after the child's longest stop (with the long grace, an hour), and from the ask, as before.
    #[test]
    fn a_fast_stop_then_a_hung_start_is_counted_the_start_time_after_the_stops_end() {
        let mut w = ApiWatch::new();
        for at in 0..=100 {
            w.looked(at, true);
        }
        w.asked_to_stop(100, api_spec().longest_grace());
        assert_eq!(w.json(101)["stopAskedLimitSecs"], 5 + 1725 + 1725 + 180, "while the stop runs, its longest");
        w.looked(101, false);
        w.stop_ended(103);
        assert_eq!(w.json(104)["stopAskedLimitSecs"], 3 + 180, "once it ended, its end and the start");
        for at in 104..103 + 180 {
            w.looked(at, false);
            assert!(w.json(at)["notServingSecs"].is_null(), "the start's time at {at} s: {}", w.json(at));
        }
        w.looked(103 + 180, false);
        let j = w.json(103 + 180);
        assert_eq!((j["notServingSecs"].as_u64(), j["stopAskedSecs"].is_null()), (Some(183), true), "counted from the ask: {j}");
    }

    /// B44 (the fresh review of #1367, F1): an asked stop that waits five minutes for a fiscal
    /// operation, then a start that serves in 20 s, counts no time not served: a good version fails
    /// no watch for the minutes of a Z report.
    #[test]
    fn a_stop_that_waits_five_minutes_for_a_fiscal_operation_then_starts_fails_no_version() {
        let mut w = ApiWatch::new();
        for at in 0..=100 {
            w.looked(at, true);
        }
        w.asked_to_stop(100, api_spec().longest_grace());
        for at in 101..=420 {
            if at == 400 {
                w.stop_ended(at);
            }
            w.looked(at, false);
            assert!(w.json(at)["notServingSecs"].is_null(), "no time not served at {at} s: {}", w.json(at));
        }
        w.looked(421, true);
        let j = w.json(421);
        assert_eq!((j["exits"].as_u64(), j["stopAskedSecs"].is_null(), j["notServingSecs"].is_null()), (Some(0), true, true), "{j}");
    }

    /// B44 (the fresh review of #1367, F3): a look whose ask began before the stop was asked, answered
    /// "serving" by the API about to stop and applied after the ask, does not clear the pause; nor does
    /// one answered while the stop runs, nor one begun before the stop ended. A look begun after the
    /// stop ended does, and a start that hangs is still counted after the start's time.
    #[test]
    fn a_look_begun_before_the_stop_does_not_clear_its_pause() {
        let mut w = ApiWatch::new();
        for at in 0..=100 {
            w.looked(at, true);
        }
        let before_the_ask = w.look_ticket(100);
        w.asked_to_stop(100, api_spec().longest_grace());
        w.looked_since(before_the_ask, 101, Look::Serves);
        assert_eq!(w.json(101)["stopAskedSecs"], 1, "the late look cleared the pause: {}", w.json(101));
        w.looked(102, true);
        assert_eq!(w.json(102)["stopAskedSecs"], 2, "an ok while the stop runs is the API being stopped: {}", w.json(102));
        let before_the_end = w.look_ticket(102);
        w.stop_ended(110);
        w.looked_since(before_the_end, 111, Look::Serves);
        assert_eq!(w.json(111)["stopAskedSecs"], 11, "a look begun before the stop ended: {}", w.json(111));
        // The start hangs: counted the start's time after the stop's end, from the ask.
        w.looked(110 + 180, false);
        assert_eq!(w.json(110 + 180)["notServingSecs"], 190);
        // A look begun after the stop ended, of an API that serves, clears it as before.
        let mut w = ApiWatch::new();
        w.looked(0, true);
        w.asked_to_stop(10, api_spec().longest_grace());
        w.stop_ended(20);
        w.looked(25, true);
        let j = w.json(25);
        assert_eq!((j["stopAskedSecs"].is_null(), j["notServingSecs"].is_null()), (true, true), "{j}");
    }

    /// B44 (the fresh review of #1370, F4): a second restart asked before the API served again pauses
    /// for its own stop and gives the start after it its full time, never the first stop's end. The
    /// count, once that runs out, is still from the first ask.
    #[test]
    fn a_second_asked_stop_does_not_reuse_the_first_stops_end() {
        let mut w = ApiWatch::new();
        for at in 0..=100 {
            w.looked(at, true);
        }
        w.asked_to_stop(100, api_spec().longest_grace());
        w.stop_ended(101);
        w.looked(150, false);
        w.asked_to_stop(200, api_spec().longest_grace());
        assert_eq!(w.json(201)["stopAskedLimitSecs"], 100 + 5 + 1725 + 1725 + 180, "while the second stop runs, its longest: {}", w.json(201));
        w.stop_ended(210);
        for at in 211..210 + 180 {
            w.looked(at, false);
            assert!(w.json(at)["notServingSecs"].is_null(), "the second start's time at {at} s: {}", w.json(at));
        }
        w.looked(210 + 180, false);
        let j = w.json(210 + 180);
        assert_eq!((j["notServingSecs"].as_u64(), j["stopAskedSecs"].is_null()), (Some(290), true), "counted from the first ask: {j}");
    }

    /// B44 (the fresh review's 5d): the service's own stop and a reload in place (setup, FR-20.18)
    /// are stops the supervisor asked for, as `restart api` is: no exit, and no time not served.
    #[tokio::test]
    async fn a_shutdown_and_a_reload_are_asked_stops_too() {
        let sup = Supervisor::start(vec![sleeper(API_CHILD)], FAST);
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
        {
            let mut w = sup.api_watch.lock().unwrap();
            let now = w.now();
            w.looked(now, true);
        }
        sup.shutdown().await;
        let j = sup.status()["apiWatch"].clone();
        assert!(j["stopAskedSecs"].is_u64() && j["exits"] == 0, "the service's stop: {j}");
        // B44 (the fresh review of #1370, 10b): the keeper marked the stop's end, so the pause is the
        // stop's real time and the start's, never the child's longest stop (5 + 15 + 15 s) and it.
        let start = crate::helper::Tuning::default().down_secs;
        assert!(j["stopAskedLimitSecs"].as_u64().is_some_and(|l| l <= 2 + start), "the stop's end, as the keeper saw it: {j}");

        // A reload: `run`'s round ends with RELOAD, and its supervisor stops every child.
        let _one = PROCESS_WATCH.lock().await;
        #[cfg(windows)]
        let endpoint = format!(r"\\.\pipe\lgr-server-test-reload-{}", std::process::id());
        #[cfg(unix)]
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let endpoint = dir.path().join("control.sock").display().to_string();
        let kept: Arc<Mutex<Option<Arc<Supervisor>>>> = Arc::new(Mutex::new(None));
        let keep = kept.clone();
        let code = run(endpoint, FAST, std::future::pending::<()>(), move |sup| async move {
            sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
            sup.add(sleeper(API_CHILD));
            wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
            {
                // Serving, and no stop asked before this one.
                let mut w = sup.api_watch.lock().unwrap();
                let now = w.now();
                w.looked(now, true);
            }
            *keep.lock().unwrap() = Some(sup.clone());
            sup.request_reload();
            Ok(())
        })
        .await;
        assert_eq!(code, RELOAD);
        let sup = kept.lock().unwrap().clone().unwrap();
        let j = sup.status()["apiWatch"].clone();
        assert!(j["stopAskedSecs"].is_u64(), "the reload's stop: {j}");
    }

    /// B44, on a fake clock: three exits, how long ago each was, and the time not served counted from
    /// the moment an API that served stopped serving.
    #[test]
    fn the_api_watch_counts_exits_and_the_time_not_served() {
        let mut w = ApiWatch::new();
        w.looked(0, false);
        w.exited(10);
        w.looked(20, false);
        let j = w.json(30);
        assert_eq!((j["exits"].as_u64(), j["served"].as_bool()), (Some(1), Some(false)));
        assert!(j["notServingSecs"].is_null(), "not before it first served: the migrations of the first start are the deadline's");
        w.looked(40, true);
        assert!(w.json(41)["notServingSecs"].is_null(), "it serves");
        w.exited(100);
        w.exited(160);
        let j = w.json(200);
        assert_eq!(j["exits"], 3);
        assert_eq!(j["exitSecsAgo"], serde_json::json!([190, 100, 40]));
        assert_eq!(j["notServingSecs"], 100, "since the exit that ended its serving");
        w.looked(210, false);
        assert_eq!(w.json(380)["notServingSecs"], 280, "an ask that says it does not serve does not move the start of it");
        w.looked(390, true);
        assert!(w.json(391)["notServingSecs"].is_null());
        // A stopping API says ok false and its process runs: it does not serve.
        w.looked(400, false);
        assert_eq!(w.json(430)["notServingSecs"], 30);
        // Only the latest 32 are listed, and the count goes on.
        for at in 0..40 {
            w.exited(500 + at);
        }
        let j = w.json(600);
        assert_eq!((j["exits"].as_u64(), j["exitSecsAgo"].as_array().map(|a| a.len())), (Some(43), Some(32)));
        assert_eq!(j["exitSecsAgo"][31], 61);
    }

    /// B44: `lgr-server status` says the same as `--json`, and nothing where the status says nothing.
    #[test]
    fn the_status_line_says_what_the_json_says() {
        let mut w = ApiWatch::new();
        let line = |w: &ApiWatch, now| api_watch_line(&serde_json::json!({ "apiWatch": w.json(now) }));
        assert_eq!(line(&w, 0).as_deref(), Some("  api      not served yet, 0 exits since the start; under watch until it serves 300 s with no exit"));
        w.looked(10, true);
        w.exited(20);
        assert_eq!(line(&w, 50).as_deref(), Some("  api      not serving for 30 s, 1 exits since the start; under watch until it serves 300 s with no exit"));
        w.looked(60, true);
        w.looked(360, true);
        assert_eq!(line(&w, 360).as_deref(), Some("  api      serving, 1 exits since the start"));
        // B44: an asked stop and start says so, never "serving", and is then counted from the ask.
        w.asked_to_stop(400, API_GRACE);
        w.looked(401, false);
        assert_eq!(line(&w, 412).as_deref(), Some("  api      restarting on request for 12 s (counted as not serving after 265 s), 1 exits since the start"));
        w.looked(665, false);
        assert_eq!(line(&w, 665).as_deref(), Some("  api      not serving for 265 s, 1 exits since the start"));
        assert_eq!(api_watch_line(&serde_json::json!({ "apiWatch": { "exits": 0 } })).as_deref(), Some("  api      not served yet, 0 exits since the start; under watch: unknown"));
        assert_eq!(api_watch_line(&serde_json::json!({ "apiWatch": null })), None);
        assert_eq!(api_watch_line(&serde_json::json!({})), None);
        let errors = |answers: u64, before: serde_json::Value, exits: u64| error_answers_line(&serde_json::json!({ "errorAnswers": { "errors": answers / 100, "answers": answers, "secs": 7260, "before": before, "exits": exits } }));
        assert_eq!(errors(300, serde_json::json!({ "errors": 1, "answers": 900 }), 0).as_deref(), Some("  errors   3 in 300 answers in the 121 min since the handover; before it 1 in 900 (of all requests, those the pages make by themselves too: a few failed sales are a small share; a 503 is counted as no error)"));
        assert_eq!(errors(0, serde_json::Value::Null, 4).as_deref(), Some("  errors   0 in 0 answers in the 121 min since the handover; its API ended by itself 4 times (of all requests, those the pages make by themselves too: a few failed sales are a small share; a 503 is counted as no error)"));
        assert_eq!(errors(0, serde_json::Value::Null, 0), None);
        assert_eq!((error_answers_line(&serde_json::json!({ "errorAnswers": null })), error_answers_line(&serde_json::json!({}))), (None, None));
    }

    /// B44: the word the tills' turn reads. Under watch until the API has served its clean time with
    /// no exit in between, then not, for the rest of the process.
    #[test]
    fn the_version_is_under_watch_until_its_api_served_five_clean_minutes() {
        let mut w = ApiWatch::new();
        assert_eq!(w.json(0)["cleanSecs"], 300);
        assert_eq!(w.json(0)["underWatch"], true, "nothing served yet");
        w.looked(10, true);
        w.looked(200, true);
        // An exit starts the five minutes again.
        w.exited(250);
        w.looked(260, true);
        assert_eq!(w.json(500)["underWatch"], true, "250 s of serving since the exit");
        w.looked(400, false);
        w.looked(401, true);
        w.looked(700, true);
        assert_eq!(w.json(700)["underWatch"], true, "a stretch of not serving starts it again too");
        w.looked(701, true);
        assert_eq!(w.json(701)["underWatch"], false, "300 s served with no exit");
        // Then it stays said, whatever follows: the second part of the watch is the helper's.
        w.exited(800);
        w.looked(900, false);
        assert_eq!(w.json(900)["underWatch"], false);
        // A lane's tuning (`update/helper.json`) moves it with the helper's confirmation.
        let mut w = ApiWatch::new();
        w.set_clean_secs(30);
        w.looked(0, true);
        w.looked(30, true);
        assert_eq!(w.json(30)["underWatch"], false);
    }

    /// B44: the supervisor asks every second while the API is under watch, not when the status asked
    /// within that second, and never once it is clean; an answer is serving only when the API says `ok`.
    #[test]
    fn the_supervisor_asks_the_api_each_second_while_it_is_under_watch() {
        let mut w = ApiWatch::new();
        assert!(w.due(0));
        w.looked(0, true);
        assert!(!w.due(0) && w.due(1));
        w.looked(300, true);
        assert!(!w.under_watch(), "clean now");
        for now in [300, 301, 305, 3_600, 86_400] {
            assert!(!w.due(now), "once clean no look is due, at {now} s");
        }
        assert!(says_it_serves(&Ok((200, r#"{"ok":true,"uptimeSecs":3}"#.into()))));
        assert!(!says_it_serves(&Ok((200, r#"{"ok":false,"stopping":true}"#.into()))));
        assert!(!says_it_serves(&Ok((503, r#"{"ok":true}"#.into()))));
        assert!(!says_it_serves(&Err(anyhow::anyhow!("connection refused"))));
    }

    /// B44: once clean the supervisor's own looks end, and the time not served is only what the asks
    /// of others saw: never "down since it went clean" for an API nobody asked, an exit alone starts
    /// nothing, and the time runs from the first ask that found it not serving to the latest ask.
    #[test]
    fn once_clean_the_time_not_served_is_what_the_asks_of_others_saw() {
        let mut w = ApiWatch::new();
        w.looked(0, true);
        w.looked(300, true);
        assert!(!w.under_watch());
        assert!(w.json(5_000)["notServingSecs"].is_null(), "nobody asked: nothing said");
        w.exited(800);
        assert!(w.json(5_000)["notServingSecs"].is_null(), "an exit once clean says nothing of how long it stays down");
        w.looked(5_000, false);
        assert_eq!(w.json(5_000)["notServingSecs"], 0);
        w.looked(5_060, false);
        assert_eq!(w.json(9_000)["notServingSecs"], 60, "as far as the latest ask saw, not to now");
        w.looked(5_070, true);
        assert!(w.json(9_000)["notServingSecs"].is_null());
        // Under watch the exit itself starts it: the supervisor asks each second then.
        let mut w = ApiWatch::new();
        w.looked(0, true);
        w.exited(10);
        assert_eq!(w.json(12)["notServingSecs"], 2);
    }

    /// B44: the supervisor's own look ends once the API is clean (for the rest of the process, a
    /// reload's round too), and goes on while it is under watch.
    #[tokio::test(start_paused = true)]
    async fn the_supervisors_look_ends_once_the_api_is_clean() {
        let sup = Arc::new(Supervisor::new(FAST));
        assert!(tokio::time::timeout(Duration::from_secs(30), look_at_api(&sup)).await.is_err(), "under watch it goes on");
        {
            let mut w = sup.api_watch.lock().unwrap();
            w.set_clean_secs(0);
            w.looked(0, true);
        }
        assert!(tokio::time::timeout(Duration::from_secs(30), look_at_api(&sup)).await.is_ok(), "clean: it ends");
    }

    /// B52, on a fake clock: an API handed over to is judged by its own exits and its own time, from the switch on.
    #[test]
    fn nothing_of_the_api_before_is_held_against_the_one_handed_over_to() {
        let mut w = ApiWatch::new();
        w.set_clean_secs(100);
        w.looked(0, true);
        w.exited(10);
        w.exited(20);
        w.looked(30, false);
        w.asked_to_stop(40, API_GRACE);
        let before = w.look_ticket(50);
        w.handed_over(50, true);
        let j = w.json(60);
        assert_eq!((j["exits"].as_u64(), j["exitSecsAgo"].as_array().map(Vec::len), j["served"].as_bool(), j["underWatch"].as_bool()), (Some(0), Some(0), Some(true), Some(true)), "{j}");
        assert!(j["notServingSecs"].is_null() && j["stopAskedSecs"].is_null() && j["cleanSecs"] == 100, "{j}");
        // A look begun before the switch, answered by the API before: nothing of this one.
        w.looked_since(before, 61, Look::Refuses);
        assert!(w.json(62)["notServingSecs"].is_null());
        // It exits before anyone looked: an exit of its own, and time not served from then.
        w.exited(70);
        assert_eq!((w.json(75)["exits"].as_u64(), w.json(75)["notServingSecs"].as_u64()), (Some(1), Some(5)));
        // Clean before the switch: under watch again after it, for the whole clean time.
        let mut w = ApiWatch::new();
        w.looked(0, true);
        w.looked(300, true);
        assert!(!w.under_watch());
        w.handed_over(1000, true);
        w.looked(1299, true);
        assert!(w.under_watch());
        w.looked(1300, true);
        assert!(!w.under_watch());
    }

    /// FR-20.140 (rows 11, 12 and 80): a version handed over to is judged by the helper's numbers, past its clean minutes, for
    /// as long as this supervisor runs; its own version never is, nor one before any handover.
    #[test]
    fn the_supervisor_judges_the_version_it_handed_over_to() {
        let day = 86_400;
        let over = |another| {
            let mut w = ApiWatch::new();
            w.handed_over(100, another);
            for at in [101, 400, day] {
                w.looked(at, true);
                w.judge(at);
            }
            assert_eq!((w.under_watch(), w.failed.clone(), w.looks(), w.watches_alone()), (false, None, another, another));
            w
        };
        // Row 80: three exits in ten minutes, a day on; two, and one much later, are none.
        for (last, fails) in [(day + 500, true), (day + 700, false)] {
            let mut w = over(true);
            for at in [day + 5, day + 50, last] {
                w.exited(at);
                w.looked(at + 1, true);
                w.judge(at + 1);
            }
            assert_eq!((w.failed.is_some(), w.watches_alone(), w.looks()), (fails, !fails, !fails), "{last}");
            assert_eq!(w.json(last + 1)["failed"].is_string(), fails);
        }
        // Row 12, a day on: from its exit, which nobody has to look for.
        let mut w = over(true);
        w.exited(day + 10);
        w.judge(day + 189);
        assert_eq!(w.failed, None);
        w.judge(day + 190);
        assert_eq!(w.failed.as_deref(), Some("its API has not served for 180 s"));
        // Said until another serves.
        w.looked(day + 200, true);
        w.judge(day + 9000);
        assert!(w.failed.is_some());
        w.handed_over(day + 9000, false);
        assert!(w.failed.is_none());

        // Nothing clean by twenty minutes; the time of a stop that was asked for is not counted.
        for (stops, fails_at) in [(false, 1300), (true, 1400)] {
            let mut w = ApiWatch::new();
            w.handed_over(100, true);
            if stops {
                w.asked_to_stop(150, API_GRACE);
                w.judge(200);
                w.stop_ended(240);
                w.looked(250, true);
            }
            for at in (260..fails_at).step_by(20) {
                w.looked(at, at % 40 == 0);
                w.judge(at);
                assert_eq!(w.failed, None, "{at}");
            }
            w.looked(fails_at - 1, true);
            w.judge(fails_at - 1);
            assert_eq!(w.failed, None);
            w.judge(fails_at);
            assert!(w.failed.as_ref().is_some_and(|f| f.contains("cleanly")), "{:?}", w.failed);
        }

        let mut own = over(false);
        let mut never = ApiWatch::new();
        never.looked(0, true);
        for w in [&mut own, &mut never] {
            for n in 0..5 {
                w.exited(day + n);
            }
            w.judge(day + 9000);
            assert!(w.failed.is_none() && w.json(day + 9000)["failed"].is_null());
        }
    }

    /// FR-20.140 (the review's P1), on a clock that jumps: the machine sleeps an hour in the first five minutes, while the API
    /// serves and while it is away. The hour is 15 s of the watch's, and a bad version is failed all the same.
    #[test]
    fn a_machine_that_slept_is_not_held_against_the_version_handed_over_to() {
        const HOUR: u64 = 3600;
        // As the supervisor does each second: what the API said, and then the verdict.
        fn turn(w: &mut ApiWatch, real: u64, serves: bool) -> u64 {
            let now = w.tick(real);
            w.looked(now, serves);
            w.judge(now);
            now
        }
        let slept = |away_from: u64| {
            let mut w = ApiWatch::new();
            w.handed_over(0, true);
            for real in 1..=120 {
                turn(&mut w, real, real < away_from);
            }
            assert_eq!(turn(&mut w, 120 + HOUR, 120 < away_from), 135, "the hour is 15 s");
            assert_eq!(w.failed, None);
            w
        };
        // It served, and serves on: clean after five minutes of its own, the hour 15 s of them.
        let mut w = slept(1000);
        for real in 121..=285 {
            assert!(w.under_watch(), "{real}");
            turn(&mut w, real + HOUR, true);
        }
        assert!(w.watches_alone());
        // It was away for 21 s and serves again; or it does not, for the three minutes it is given.
        let mut w = slept(100);
        turn(&mut w, 121 + HOUR, true);
        assert!(w.failed.is_none() && w.json(136)["notServingSecs"].is_null());
        let mut w = slept(100);
        for real in 121..265 {
            turn(&mut w, real + HOUR, false);
            assert_eq!(w.failed, None, "{real}");
        }
        turn(&mut w, 265 + HOUR, false);
        assert_eq!(w.failed.as_deref(), Some("its API has not served for 180 s"));
        // It never runs clean: by twenty minutes awake.
        let mut w = slept(1000);
        for real in 121..1185 {
            turn(&mut w, real + HOUR, real % 5 != 0);
            assert_eq!(w.failed, None, "{real}");
        }
        turn(&mut w, 1185 + HOUR, true);
        assert!(w.failed.as_ref().is_some_and(|f| f.contains("cleanly")));
        // An exit found on waking, before any look, and two after it: a crash loop like any other.
        let mut w = slept(1000);
        for real in [150, 160, 170] {
            let now = w.tick(real + HOUR);
            w.exited(now);
        }
        turn(&mut w, 171 + HOUR, false);
        assert!(w.failed.as_ref().is_some_and(|f| f.contains("exited 3 times")));
        // This supervisor's own version, whose word is the tills' turn's alone: the clock is the machine's, as it was.
        let mut own = ApiWatch::new();
        own.looked(0, true);
        assert_eq!(own.tick(HOUR), HOUR);
        // And once nobody looks every second, no gap is a sleep.
        own.looked(HOUR, true);
        own.handed_over(HOUR, false);
        assert_eq!(own.tick(2 * HOUR), 2 * HOUR);
    }

    /// FR-20.140 (the review's P2): a look missed now and then does not begin the five minutes again, so it fails no version;
    /// one that does not serve some seconds of each minute never runs clean, and fails at twenty minutes as before.
    #[test]
    fn a_look_missed_now_and_then_is_not_held_against_the_version_handed_over_to() {
        let runs = |misses: &dyn Fn(u64) -> bool, secs: u64| {
            let mut w = ApiWatch::new();
            w.handed_over(0, true);
            let mut clean = None;
            for at in 1..=secs {
                w.looked(at, !misses(at));
                w.judge(at);
                if let Some(why) = &w.failed {
                    return (clean, Some((at, why.clone())));
                }
                clean = clean.or((!w.under_watch()).then_some(at));
            }
            (clean, None)
        };
        assert_eq!(runs(&|_| false, 86_400), (Some(300), None));
        // Missed at 290 s: the second before it and the one after it are not served, ten each.
        assert_eq!(runs(&|at| at % 290 == 0, 86_400), (Some(322), None));
        assert_eq!(runs(&|at| at % 60 == 0, 86_400).1, None);
        let never = Some((1200, "it did not run cleanly for 300 s within 1200 s".to_string()));
        for (every, away) in [(60, 5), (240, 60), (300, 120), (10, 1), (2, 1)] {
            assert_eq!(runs(&|at| at % every < away, 1300), (None, never.clone()), "{away} s of every {every}");
        }
        // One long time away, and then well: five minutes from there.
        assert_eq!(runs(&|at| (100..270).contains(&at), 86_400), (Some(570), None));
        // An exit begins them again, however well it ran.
        let mut w = ApiWatch::new();
        w.handed_over(0, true);
        for at in 1..=299 {
            w.looked(at, true);
        }
        w.exited(299);
        w.looked(300, true);
        for at in 301..600 {
            w.looked(at, true);
        }
        assert!(w.under_watch());
        w.looked(600, true);
        assert!(!w.under_watch());
        // The time of a stop that was asked for is neither served nor missed.
        let mut w = ApiWatch::new();
        w.handed_over(0, true);
        w.looked(200, true);
        w.asked_to_stop(200, API_GRACE);
        w.looked(230, false);
        w.stop_ended(240);
        w.looked(250, false);
        w.looked(260, true);
        w.looked(359, true);
        assert!(w.under_watch());
        w.looked(360, true);
        assert!(!w.under_watch());
        // One whose pause ran out was not served from the ask on.
        let mut w = ApiWatch::new();
        w.handed_over(0, true);
        w.looked(290, true);
        w.asked_to_stop(290, API_GRACE);
        w.stop_ended(291);
        w.looked(290 + 180, false);
        w.looked(291 + 180, false);
        w.looked(291 + 181, true);
        w.looked(291 + 240, true);
        assert!(w.under_watch());
    }

    /// FR-20.140 (the second review's points 1 to 3): the watch as [`look_at_api`] drives it, on a clock of ours.
    mod as_the_loop_drives_it {
        use super::*;
        const DAY: u64 = 86_400;
        type Ran = (Option<u64>, Option<u64>);

        /// A second, the time read, the ask (one with no answer takes 2 s), the time read again, the look, the verdict.
        /// `stall`: how long the supervisor itself did not run before this look. When it was clean, and when it failed.
        fn runs(ask: &dyn Fn(u64) -> Look, exits: &dyn Fn(u64) -> bool, stall: &dyn Fn(u64) -> u64, secs: u64) -> Ran {
            let mut w = ApiWatch::new();
            w.handed_over(0, true);
            let (mut t, mut clean) = (0, None);
            while t < secs {
                let from = t;
                t += 1 + stall(t);
                for at in from + 1..=t {
                    if exits(at) {
                        let now = w.tick(at);
                        w.exited(now);
                    }
                }
                let ticket = w.tick(t);
                let ticket = w.look_ticket(ticket);
                let look = ask(t);
                if look == Look::Silent {
                    t += 2;
                }
                let now = w.tick(t);
                w.looked_since(ticket, now, look);
                w.judge(now);
                clean = clean.or((!w.under_watch()).then_some(t));
                if w.failed.is_some() {
                    return (clean, Some(t));
                }
            }
            (clean, None)
        }
        const NO: fn(u64) -> bool = |_| false;
        const NONE: fn(u64) -> u64 = |_| 0;
        fn when(bad: bool, look: Look) -> Look {
            if bad { look } else { Look::Serves }
        }

        #[test]
        fn a_bad_version_is_failed_by_its_time() {
            for look in [Look::Refuses, Look::Silent] {
                for (what, ran, by) in [
                    ("never serves", runs(&|_| look, &NO, &NONE, DAY), 183),
                    ("every second look", runs(&|t| when(t / 3 % 2 == 0, look), &NO, &NONE, DAY), 1203),
                    ("away 5 s of every minute", runs(&|t| when(t % 60 < 5, look), &NO, &NONE, DAY), 1203),
                    ("away 20 s of every four minutes", runs(&|t| when(t % 240 < 20, look), &NO, &NONE, DAY), 1203),
                ] {
                    assert!(ran.0.is_none() && ran.1.is_some_and(|at| at <= by), "{what}, {look:?}: {ran:?}");
                }
            }
            for (every, by) in [(60, 180), (240, 720), (299, 897)] {
                let ran = runs(&|t| when(t >= every && t % every < 6, Look::Refuses), &|t| t % every == 0, &NONE, DAY);
                assert!(ran.1.is_some_and(|at| at <= by), "exits every {every} s: {ran:?}");
            }
            // Each look alone by itself: one in two, in three, in four hangs.
            for one_in in [2, 3, 4] {
                let n = std::cell::Cell::new(0);
                let ran = runs(&|_| when(n.replace(n.get() + 1) % one_in == 0, Look::Silent), &NO, &NONE, DAY);
                assert!(ran.0.is_none() && ran.1.is_some_and(|at| at <= 1203), "one look in {one_in} hangs: {ran:?}");
            }
        }

        #[test]
        fn a_good_version_on_a_slow_machine_is_not_failed() {
            for every in [15, 30, 56] {
                let next = std::cell::Cell::new(every);
                let ran = runs(&|t| when(t >= next.get() && next.replace(t + every) > 0, Look::Silent), &NO, &NONE, DAY);
                assert!(ran.0.is_some() && ran.1.is_none(), "one look with no answer every {every} s: {ran:?}");
            }
            // Each look hangs by a chance of so many in 1000: 400 runs of each, by a generator of ours.
            for chance in [10, 20, 30] {
                let failed = (1..=400u64).filter(|seed| {
                    let x = std::cell::Cell::new(0x9E37_79B9_7F4A_7C15u64.wrapping_mul(*seed) | 1);
                    let next = || {
                        let mut v = x.get();
                        v ^= v << 13;
                        v ^= v >> 7;
                        v ^= v << 17;
                        x.set(v);
                        v
                    };
                    (0..20).for_each(|_| _ = next());
                    runs(&|_| when((next() >> 20) % 1000 < chance, Look::Silent), &NO, &NONE, 1300).1.is_some()
                });
                assert_eq!(failed.count(), 0, "{chance} in 1000");
            }
        }

        /// Where the supervisor itself runs only now and then the clock goes on, 15 s for each time.
        #[test]
        fn a_supervisor_that_seldom_runs_judges_all_the_same() {
            for gap in [10, 14, 15, 16, 30, 300] {
                for look in [Look::Refuses, Look::Silent] {
                    let ran = runs(&|_| look, &NO, &|_| gap, DAY);
                    assert!(ran.0.is_none() && ran.1.is_some_and(|at| at <= 180.max(12 * (gap + 3)) + 2 * (gap + 3)), "never serves, a gap of {gap} s: {ran:?}");
                }
                let good = runs(&|_| Look::Serves, &NO, &|_| gap, DAY);
                assert!(good.0.is_some() && good.1.is_none(), "serves, a gap of {gap} s: {good:?}");
            }
            let ran = runs(&|_| Look::Refuses, &NO, &|t| if t % 2 == 0 { 30 } else { 0 }, DAY);
            assert!(ran.1.is_some_and(|at| at <= 600), "a stall before every other look: {ran:?}");
            let ran = runs(&|t| when(t % 40 >= 2, Look::Refuses), &NO, &|t| if t % 40 == 20 { 20 } else { 0 }, DAY);
            assert!(ran.0.is_none() && ran.1.is_some_and(|at| at <= 2600), "serves only right after a gap: {ran:?}");
        }

        /// The helper's watch asks each second beside the supervisor, and one hang meets both. One that lasts is no less one.
        #[test]
        fn one_hang_that_two_asks_met_is_one() {
            let after = |second: (u64, u64)| {
                let mut w = ApiWatch::new();
                w.handed_over(0, true);
                (1..=100).for_each(|at| w.looked(at, true));
                let (first, second_ticket) = (w.look_ticket(101), w.look_ticket(second.0));
                w.looked_since(first, 103, Look::Silent);
                w.looked_since(second_ticket, second.1, Look::Silent);
                w.looked(second.1 + 1, true);
                w.ran
            };
            assert_eq!(after((102, 104)), 95, "its own five seconds");
            assert_eq!(after((104, 106)), 100 - 60 - 10, "a second look with no answer");
        }

        #[test]
        fn what_a_look_came_to() {
            let ms = Duration::from_millis;
            let said = |body: &str| Ok((200, body.to_string()));
            for (answer, took, look) in [
                (said(r#"{"ok":true}"#), 1900, Look::Serves),
                (said(r#"{"ok":false}"#), 2500, Look::Refuses),
                (Ok((500, String::new())), 5, Look::Refuses),
                (Err(anyhow::anyhow!("refused")), 5, Look::Refuses),
                (Err(anyhow::anyhow!("no answer")), 1990, Look::Silent),
            ] {
                assert_eq!(Look::of(&answer, ms(took)), look, "{answer:?} in {took} ms");
            }
        }
    }

    /// B52: the supervisor's own looks had ended, the API before clean: they begin again for the one handed over to.
    #[tokio::test(start_paused = true)]
    async fn the_looks_begin_again_after_a_switch() {
        let sup = Arc::new(Supervisor::new(FAST));
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        {
            let mut w = sup.api_watch.lock().unwrap();
            w.set_clean_secs(0);
            w.looked(0, true);
            w.set_clean_secs(300);
        }
        let looking = tokio::spawn(look_at_each_api(sup.clone()));
        tokio::time::sleep(Duration::from_secs(30)).await;
        assert!(!sup.api_watch.lock().unwrap().under_watch() && !looking.is_finished());
        sup.api_watch.lock().unwrap().handed_over(0, true);
        sup.look_again.notify_one();
        tokio::time::sleep(Duration::from_secs(30)).await;
        assert!(sup.api_watch.lock().unwrap().last_look.is_some(), "asked again");
        looking.abort();
    }

    /// FR-20.140: a control socket that takes an ask and gives no answer is a silent look, one that is gone a refusal.
    #[tokio::test]
    async fn an_ask_with_no_answer_is_told_from_a_refusal() {
        #[cfg(unix)]
        use std::os::unix::net::UnixListener;
        #[cfg(windows)]
        use uds_windows::UnixListener;
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("s");
        let listens = UnixListener::bind(&socket).unwrap();
        let sup = Arc::new(Supervisor::new(FAST));
        sup.set_api_control(socket.clone(), "secret".into());
        sup.api_watch.lock().unwrap().handed_over(0, true);
        let looks = async |ms| {
            let _ = tokio::time::timeout(Duration::from_millis(ms), look_at_api(&sup)).await;
            let w = sup.api_watch.lock().unwrap();
            (w.not_serving_since.is_some(), w.alone.is_some())
        };
        assert_eq!(looks(3500).await, (true, true), "one look, with no answer");
        sup.api_watch.lock().unwrap().handed_over(0, true);
        sup.status_with_api().await;
        assert!(sup.api_watch.lock().unwrap().alone.is_some(), "the status's own ask");
        drop(listens);
        let _ = std::fs::remove_file(&socket);
        sup.api_watch.lock().unwrap().handed_over(0, true);
        assert_eq!(looks(1700).await, (true, false), "gone");
    }

    /// B44: the word ends at the clean time `update/helper.json` tunes the helper to (a lane's
    /// minutes), read when the supervisor learns its home; the default with no such file.
    #[test]
    fn the_clean_time_of_the_word_is_the_helpers_tuning() {
        use crate::install::Root;
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        std::fs::create_dir_all(root.update()).unwrap();
        let sup = Supervisor::new(FAST);
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        sup.set_home("1.0.2".into(), Some(root.clone()));
        assert_eq!(sup.status()["apiWatch"]["cleanSecs"], 300, "no tuning: the five minutes");
        std::fs::write(root.update().join("helper.json"), r#"{"cleanSecs": 45}"#).unwrap();
        sup.set_home("1.0.2".into(), Some(root));
        assert_eq!(sup.status()["apiWatch"]["cleanSecs"], 45);
    }

    /// B44 W5 (a claim nothing caught): the start an asked stop of the API is given is the helper's
    /// down rule as `update/helper.json` tunes it, read when the supervisor learns its home
    /// (`set_home`), and said as the pause's limit (`stopAskedLimitSecs`); 180 s with no such file.
    #[test]
    fn the_start_after_an_asked_stop_is_the_helpers_tuned_down_rule() {
        use crate::install::Root;
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        std::fs::create_dir_all(root.update()).unwrap();
        let grace = crate::config::api_fiscal_grace(crate::config::API_STOP_WAIT);
        let longest = crate::child::longest_stop(grace).as_secs();
        let limit_after_an_ask = |sup: &Supervisor| {
            {
                let mut w = sup.api_watch.lock().unwrap();
                let now = w.now();
                w.asked_to_stop(now, grace);
            }
            sup.status()["apiWatch"]["stopAskedLimitSecs"].as_u64()
        };
        let sup = Supervisor::new(FAST);
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        sup.set_home("1.0.2".into(), Some(root.clone()));
        assert_eq!(limit_after_an_ask(&sup), Some(longest + 180), "no tuning: the three minutes");
        std::fs::write(root.update().join("helper.json"), r#"{"downSecs": 45}"#).unwrap();
        let sup = Supervisor::new(FAST);
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        sup.set_home("1.0.2".into(), Some(root));
        assert_eq!(limit_after_an_ask(&sup), Some(longest + 45));
    }

    /// B44: a reload in place (setup, FR-20.18) is another round of the supervisor in the same
    /// process, and keeps the process's count; a supervisor of its own counts from nothing.
    #[test]
    fn a_reload_in_place_keeps_the_count() {
        let _one = PROCESS_WATCH.blocking_lock();
        let first = Supervisor::of_process(FAST);
        let before = first.api_watch.lock().unwrap().exits;
        {
            let mut w = first.api_watch.lock().unwrap();
            let now = w.now();
            w.exited(now);
        }
        drop(first);
        let reloaded = Supervisor::of_process(FAST);
        assert!(reloaded.api_watch.lock().unwrap().exits > before, "the round after a reload still counts the exit before it");
        assert_eq!(Supervisor::new(FAST).api_watch.lock().unwrap().exits, 0);
    }

    /// B44: a start of the API that failed (its program gone) is an exit, as a crash is.
    #[tokio::test]
    async fn a_start_that_failed_counts_as_an_exit() {
        let mut missing = shell(API_CHILD, "");
        missing.program = std::env::temp_dir().join("fr20-b44-no-such-program").join(if cfg!(windows) { "lgr-api.exe" } else { "lgr-api" });
        let sup = Supervisor::start(vec![missing], FAST);
        sup.set_api_control(PathBuf::from("nowhere"), "secret".into());
        let s = wait_for(&sup, |s| s["apiWatch"]["exits"].as_u64() >= Some(2)).await;
        assert!(s["children"][0]["reason"].as_str().is_some_and(|r| r.starts_with("could not start")), "{s}");
        sup.shutdown().await;
    }

    /// An API's control socket that answers one ask with `body`.
    fn api_answers_once(path: &std::path::Path, body: &'static str) -> std::thread::JoinHandle<()> {
        #[cfg(unix)]
        let listener = std::os::unix::net::UnixListener::bind(path).unwrap();
        #[cfg(windows)]
        let listener = uds_windows::UnixListener::bind(path).unwrap();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut s, _) = listener.accept().unwrap();
            let (mut got, mut chunk) = (Vec::new(), [0u8; 1024]);
            while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = s.read(&mut chunk).unwrap();
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&chunk[..n]);
            }
            s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).unwrap();
        })
    }

    /// B44: every ask of the status with the API's is a look of the watch, and the `apiWatch` it
    /// answers already says what that ask saw: once clean these asks are the only looks.
    #[tokio::test]
    async fn the_status_with_the_apis_counts_its_own_ask_as_a_look() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("api.sock");
        let sup = Supervisor::new(FAST);
        sup.set_api_control(socket.clone(), "secret".into());
        assert_eq!(sup.status()["apiWatch"]["served"], false);
        let api = api_answers_once(&socket, r#"{"ok":true,"uptimeSecs":3}"#);
        let s = sup.status_with_api().await;
        api.join().unwrap();
        assert_eq!(s["api"]["ok"], true, "{s}");
        assert_eq!(s["apiWatch"]["served"], true, "this ask saw it serve: {s}");
        // Nothing answers now: this ask saw it not serving.
        std::fs::remove_file(&socket).ok();
        let s = sup.status_with_api().await;
        assert!(matches!(s["apiWatch"]["notServingSecs"].as_u64(), Some(0 | 1)), "{s}");
    }

    /// #1062: a package moved the pointer and restarted nothing. The status says which version this
    /// home is, the one the update helper confirms an update by, and which one waits for a restart.
    /// B52 (row 83): the ingress's count, by the way every ingress of the round shares.
    #[tokio::test]
    async fn the_status_says_how_many_requests_are_on_their_way_to_the_api() {
        let sup = Supervisor::new(Policy::default());
        assert_eq!(sup.status()["onTheWay"], serde_json::Value::Null, "no ingress");
        let api = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let up = || crate::ingress::Upstream { port: api.local_addr().unwrap().port(), secret: "w-status".into() };
        sup.set_way(up().way());
        assert_eq!(sup.status()["onTheWay"], serde_json::json!({ "count": 0, "longestMs": null }));
        // Another ingress's own `Upstream`, as the tunnel's in `main.rs`.
        let reached = up().way().dial(crate::ingress::Source::Tunnel).await.map_err(|e| format!("{e:?}")).unwrap();
        let said = sup.status()["onTheWay"].clone();
        assert!(said["count"] == 1 && said["longestMs"].is_u64(), "{said}");
        drop(reached);
        assert_eq!(sup.status()["onTheWay"]["count"], 0);
    }

    #[test]
    fn the_status_says_which_version_runs_and_which_waits_for_a_restart() {
        use crate::install::{Attempt, Root, UpdateState};
        let moved = |to: &str| UpdateState { current: to.into(), last_known_good: "1.0.0".into(), attempting: Some(Attempt { version: to.into(), from: "1.0.0".into(), at: 1, by: "package".into() }), ..Default::default() };
        assert_eq!(waits_for_restart(Some(&moved("1.0.2")), "1.0.0", "1.0.0"), Some("1.0.2".into()));
        assert_eq!(waits_for_restart(Some(&moved("1.0.2")), "1.0.2", "1.0.2"), None);
        assert_eq!(waits_for_restart(Some(&UpdateState::default()), "1.0.0", "1.0.0"), None, "a state that names nothing");
        assert_eq!(waits_for_restart(None, "1.0.0", "1.0.0"), None, "no versioned root");
        // B52: 1.0.0 handed over to 1.0.2, and the pointer has not moved yet: nothing waits. Then it has.
        let marked = UpdateState { current: "1.0.0".into(), ..moved("1.0.2") };
        assert_eq!(waits_for_restart(Some(&marked), "1.0.2", "1.0.0"), None);
        assert_eq!(waits_for_restart(Some(&moved("1.0.2")), "1.0.2", "1.0.0"), None);
        // A package's install after the handover does wait, that of the version handed over from too.
        assert_eq!(waits_for_restart(Some(&moved("1.0.3")), "1.0.2", "1.0.0"), Some("1.0.3".into()));
        assert_eq!(waits_for_restart(Some(&moved("1.0.0")), "1.0.2", "1.0.0"), Some("1.0.0".into()));
        // Read from the state on disk at every status.
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        std::fs::create_dir_all(root.update()).unwrap();
        moved("1.0.2").save(&root).unwrap();
        let sup = Supervisor::new(FAST);
        assert!(sup.status()["homeVersion"].is_null() && sup.status()["waitsForRestart"].is_null(), "not set yet");
        sup.set_home("1.0.0".into(), Some(root.clone()));
        let s = sup.status();
        assert_eq!((s["homeVersion"].as_str(), s["waitsForRestart"].as_str()), (Some("1.0.0"), Some("1.0.2")));
        // Restarted: it runs what the state points at.
        sup.set_home("1.0.2".into(), Some(root));
        assert!(sup.status()["waitsForRestart"].is_null());
        assert_eq!(sup.status()["homeVersion"], "1.0.2");
        // A home with no versioned root says its version and nothing waits.
        sup.set_home("1.0.2".into(), None);
        assert!(sup.status()["waitsForRestart"].is_null());
    }

    #[tokio::test]
    async fn a_child_that_exits_7_is_left_stopped_and_says_why() {
        let sup = Supervisor::start(vec![shell("misconfigured", "exit 7")], FAST);
        let s = wait_for(&sup, |s| s["children"][0]["state"] == "stopped").await;
        assert_eq!(s["children"][0]["starts"], 1);
        assert_eq!(s["children"][0]["reason"], "exited with 7");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(sup.status()["children"][0]["starts"], 1, "a configuration error must not be retried");
        sup.shutdown().await;
    }

    /// B52: told to stop and wait while its child is down already, between two starts or left stopped, a keeper waits all the
    /// same: no due start and no request brings the child up beside the one that takes over. Let go, it starts it again, and
    /// its ladder begins anew.
    #[tokio::test]
    async fn a_keeper_told_to_wait_starts_nothing_until_it_is_let_go() {
        const SLOW: Policy = Policy { initial: Duration::from_millis(300), cap: Duration::from_millis(300), healthy: Duration::from_secs(30) };
        for (script, state, failures) in [("exit 3", "waiting", Some(2)), ("exit 7", "stopped", Some(0))] {
            let sup = Supervisor::start(vec![shell(API_CHILD, script)], SLOW);
            wait_for(&sup, |s| s["children"][0]["state"] == state && s["children"][0]["failures"].as_u64() >= failures).await;
            let halted = tokio::time::timeout(Duration::from_secs(5), sup.halt(API_CHILD, GRACE, Default::default())).await.expect("it answers");
            let halted = halted.expect("the server does not stop").unwrap_or_else(|work| panic!("{work:?}"));
            let starts = sup.starts(API_CHILD);
            assert!(sup.restart(API_CHILD).await.ok, "one on its way already when the handover began");
            tokio::time::sleep(Duration::from_millis(900)).await;
            assert_eq!(sup.starts(API_CHILD), starts, "{script}: started beside the one that takes over");
            assert_eq!((sup.status()["children"][0]["state"].as_str(), sup.child_now(API_CHILD)), (Some("waiting"), Some((false, starts.unwrap()))));
            drop(halted);
            let again = wait_for(&sup, |s| s["children"][0]["starts"].as_u64() > starts.map(u64::from) && s["children"][0]["state"] == state).await;
            assert!(again["children"][0]["failures"].as_u64() <= Some(1), "{script}: {again}");
            sup.shutdown().await;
        }
    }

    /// B52: a stop of the server is there with the end of the wait: the order comes first, and nothing is started for it.
    #[tokio::test]
    async fn a_keeper_that_is_let_go_as_the_server_stops_starts_nothing() {
        let sup = Supervisor::start(vec![sleeper("api")], FAST);
        wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
        let halted = sup.halt("api", GRACE, Default::default()).await.unwrap().unwrap_or_else(|work| panic!("{work:?}"));
        let status = sup.children.lock().unwrap()[0].status.clone();
        drop(halted);
        sup.shutdown().await;
        assert_eq!(status.lock().unwrap().starts, 1);
    }

    /// B52: from the keeper's take of the new API to the handover's end its standby is over, and the handover is not.
    #[tokio::test]
    async fn no_standby_is_started_while_a_handover_runs() {
        use crate::standby::{tests as standby, StepsFor};
        let shop = standby::shop().await;
        shop.sup.standby.lock().unwrap().handing = Some(tokio::spawn(std::future::pending()));
        let no = shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), standby::QUICK, standby::PLENTY);
        assert_eq!(no, Err("a handover runs".into()));
        shop.sup.shutdown().await;
    }

    /// B52: the task of a handover is lost with its answer once the new API serves: who serves is the answer.
    #[tokio::test]
    async fn a_handovers_lost_answer_is_who_serves() {
        use crate::handover::{Limits, Switched};
        use crate::standby::{tests as standby, StepsFor};
        let shop = standby::shop().await;
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), standby::QUICK, standby::PLENTY).unwrap();
        shop.reaches("proven").await;
        shop.save(shop.marked());
        let sup = shop.sup.clone();
        let asked = tokio::spawn(async move { sup.hand_over(Limits { switched: Switched::Waits(Duration::from_secs(60)), ..Default::default() }).await });
        standby::until("the new API serves", || async { shop.sup.serving().version() == "2.0.0" }).await;
        shop.sup.standby.lock().unwrap().handing.as_ref().unwrap().abort();
        assert_eq!(asked.await.unwrap(), Ok(()));
        shop.sup.shutdown().await;
    }

    /// B52: a stop of the server returns when the handover it cut is gone, what it held let go: the database is stopped next.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stop_waits_for_the_end_of_the_handover_it_cuts() {
        struct Holds(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for Holds {
            fn drop(&mut self) {
                std::thread::sleep(Duration::from_millis(400));
                self.0.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let (sup, let_go) = (Supervisor::new(FAST), Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let holds = Holds(let_go.clone());
        let (begun, has_begun) = tokio::sync::oneshot::channel();
        sup.standby.lock().unwrap().handing = Some(tokio::spawn(async move {
            let _holds = holds;
            let _ = begun.send(());
            std::future::pending::<()>().await;
        }));
        has_begun.await.unwrap();
        sup.shutdown().await;
        assert!(let_go.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn restart_and_shutdown_reach_a_running_child() {
        let sup = Supervisor::start(vec![sleeper("api")], FAST);
        let first = wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
        let pid = first["children"][0]["pid"].as_u64().unwrap();
        assert!(sup.restart("api").await.ok);
        assert!(!sup.restart("nonesuch").await.ok);
        let again = wait_for(&sup, |s| s["children"][0]["state"] == "running" && s["children"][0]["pid"].as_u64() != Some(pid)).await;
        assert_eq!(again["children"][0]["starts"], 2);
        let t0 = Instant::now();
        sup.shutdown().await;
        assert!(t0.elapsed() < GRACE + Duration::from_secs(5));
    }

    /// FR-20.18: what the ingresses accepted ends with the round, so a connection kept alive never
    /// reaches the old round after a restart in place.
    #[tokio::test]
    async fn a_stop_ends_the_connections_the_ingresses_accepted() {
        let sup = Supervisor::new(FAST);
        let (open, ended) = tokio::sync::oneshot::channel::<()>();
        sup.connections().spawn(async move {
            let _open = open;
            std::future::pending::<()>().await
        });
        sup.shutdown().await;
        let ended = tokio::time::timeout(Duration::from_secs(5), ended).await.expect("the connection outlived the stop");
        assert!(ended.is_err(), "ended by the stop, not answered");
    }

    /// #370: the night restart's request stops everything as a service stop does, and the supervisor
    /// says it stopped to start again in place, never with an exit code.
    #[tokio::test]
    async fn a_request_to_start_again_in_place_stops_everything_first() {
        let _one = PROCESS_WATCH.lock().await;
        #[cfg(windows)]
        let endpoint = format!(r"\\.\pipe\lgr-server-test-reexec-{}", std::process::id());
        #[cfg(unix)]
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let endpoint = dir.path().join("control.sock").display().to_string();
        let kept: Arc<Mutex<Option<Arc<Supervisor>>>> = Arc::new(Mutex::new(None));
        let keep = kept.clone();
        let code = run(endpoint, FAST, std::future::pending::<()>(), move |sup| async move {
            sup.add(sleeper("api"));
            wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
            *keep.lock().unwrap() = Some(sup.clone());
            sup.request_reexec();
            Ok(())
        })
        .await;
        assert_eq!(code, crate::night_restart::REEXEC);
        let sup = kept.lock().unwrap().clone().unwrap();
        assert_eq!(sup.status()["children"].as_array().map(|c| c.len()), Some(0), "every child was stopped before it returned");
    }

    /// #370: systemd's SIGTERM, arriving while the children stop for a restart in place, is a stop:
    /// the supervisor exits instead of starting again into a machine going down.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_asked_for_while_restarting_in_place_wins() {
        let _one = PROCESS_WATCH.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let endpoint = dir.path().join("control.sock").display().to_string();
        let stop = Arc::new(tokio::sync::Notify::new());
        let asked = stop.clone();
        let code = run(endpoint, FAST, async move { asked.notified().await }, move |sup| async move {
            // It ignores SIGTERM, so its stop waits out the grace: the window the stop lands in.
            let mut stubborn = shell("api", "trap '' TERM; sleep 30");
            stubborn.grace = Duration::from_secs(2);
            sup.add(stubborn);
            wait_for(&sup, |s| s["children"][0]["state"] == "running").await;
            // Its own task: the start is aborted once the restart is asked for.
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                stop.notify_one();
            });
            sup.request_reexec();
            Ok(())
        })
        .await;
        assert_eq!(code, 0);
    }

    #[tokio::test]
    async fn a_child_that_cannot_start_is_retried_and_says_why() {
        let mut spec = shell("missing", "");
        spec.program = PathBuf::from("this-program-does-not-exist-lgr");
        let sup = Supervisor::start(vec![spec], FAST);
        let s = wait_for(&sup, |s| s["children"][0]["failures"].as_u64() >= Some(2)).await;
        assert!(s["children"][0]["reason"].as_str().unwrap().starts_with("could not start"));
        sup.shutdown().await;
    }
}
