//! B57 (#1288, FR-20.128): the check after an update. Design: `docs/architecture/updates-without-a-gap.md`,
//! "The check after an update".
//!
//! A new version is on trial until its verdict, not until its page rendered. Right before the
//! installer, the shell keeps what was true under the version before (`Snapshot`); from `shell_ready`
//! the new one asks three things of itself (`judge`), and the verdict is one of four (`Outcome`).
//!
//! ⚠ **`failed` means: it worked under X minutes ago, and under Y it does not**, watched without a break
//! for the whole window. Whatever cannot be held against X is *not made*, with its reason.
//!
//! This file decides and keeps; it reads no network, port or process. `main.rs` looks and acts.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::update::same_version;

/// The window of each check, from `shell_ready`, and how long a failure is watched before it is one.
pub const WINDOW_SECS: i64 = 180;
/// How long after the install a check is still asked again before the verdict is `held`, and how old a
/// snapshot may be for something to have worked "minutes ago".
pub const HOLD_SECS: i64 = 15 * 60;
/// A device "answered under X" when it did in the hour before the installer.
pub const ANSWERED_SECS: i64 = 60 * 60;
/// A person asked the printer so many times in a row, and it answered none, before its silence counts
/// (row 38; the contract's rule 10).
pub const SILENT_ASKS: u32 = 3;
/// Commands less than this apart are one ask: a press sends several.
pub const ONE_ASK_SECS: u64 = 30;
/// Two looks further apart than this saw no "whole window" (the machine slept): the watch starts over.
pub const GAP_SECS: i64 = 60;
/// Answered reports in a row that carried a verdict nobody acknowledged: a hub from before B57.
pub const OLD_HUB_REPORTS: u32 = 4;
/// How often the verdict is said again on a report of its own, once `OLD_HUB_REPORTS` went by.
pub const SLOW_AGAIN_SECS: u64 = 15 * 60;

/// The words of the design page. ⚠ Added to, never renamed: the hub and the Desktops page read them.
pub mod reason {
    pub const SERVER_AWAY: &str = "server_away";
    pub const SERVER_CHANGED: &str = "server_changed";
    pub const NO_DEVICE: &str = "no_device";
    pub const NO_PORT: &str = "no_port";
    pub const HELD_ELSEWHERE: &str = "held_elsewhere";
    pub const NOT_BEFORE: &str = "not_before";
    pub const PORT_GONE: &str = "port_gone";
    pub const SILENT_BEFORE: &str = "silent_before";
    /// No command reached the printer yet (a hub that asks no status after a registration): its
    /// silence says nothing.
    pub const NOT_ASKED: &str = "not_asked";
    /// It leaves what reached it unanswered, and that cannot be held against this version.
    pub const UNANSWERED: &str = "unanswered";
    /// The till's window was open under X and is not now: a person closed it, or opened none yet.
    pub const WINDOW_CLOSED: &str = "window_closed";
    /// The hub's own refusals of a bridge (rule 11): never the version's fault.
    pub const REGISTRATION_FAILED: &str = "registration_failed";
    pub const ORG_HOME_ELSEWHERE: &str = "org_home_elsewhere";
    pub const DEVICE_TAKEN_OFF: &str = "device_taken_off";
    pub const DESKTOP_CHECK_UNAVAILABLE: &str = "desktop_check_unavailable";
    pub const TOKEN_FAILED: &str = "token_failed";
    pub const ORG_MOVED: &str = "org_moved";
}

/// A moment: the wall clock (Unix seconds) and the machine's uptime.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Moment {
    pub at: i64,
    pub uptime: Option<i64>,
}

/// Seconds from `then` to `now`. ⚠ By the uptime within one boot, so that a step of the clock moves
/// nothing; across a boot (`booted`, or an uptime that went back) by the wall clock, and at least by
/// the uptime since that boot, where a dead clock battery says less.
pub fn elapsed(then: Moment, now: Moment, booted: bool) -> i64 {
    match (then.uptime, now.uptime) {
        (Some(a), Some(b)) if !booted && b >= a => b - a,
        (_, up) => (now.at - then.at).max(up.filter(|_| booted || then.uptime > up).unwrap_or(0)),
    }
}

/// Whether `then` was less than `secs` ago. ⚠ Across a boot only a wall clock that says so counts: a
/// clock set back is no proof.
fn within(secs: i64, then: Moment, now: Moment, booted: bool) -> bool {
    let crossed = booted || matches!((then.uptime, now.uptime), (Some(a), Some(b)) if b < a) || then.uptime.is_none() || now.uptime.is_none();
    (!crossed || now.at >= then.at) && elapsed(then, now, booted) < secs
}

/// One device under X, right before the installer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeviceBefore {
    pub id: String,
    pub registered: bool,
    /// The machine listed its port. ⚠ A port given by a link's name (Linux) is never listed.
    pub port_shown: bool,
    /// Seconds since it last answered a command, if it did while X ran.
    pub answered_secs_ago: Option<i64>,
}

/// What was true under X, kept right before Y's installer starts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Snapshot {
    pub from: String,
    pub to: String,
    pub turn: Option<String>,
    pub taken: Moment,
    /// The server's build (`x-lgr-build`), if it says one.
    pub server_build: Option<String>,
    /// The app's page came along the window's path.
    pub page: bool,
    /// The till's window was open, its page loaded.
    pub window: bool,
    pub devices: Vec<DeviceBefore>,
}

/// What a look at the server found.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PageLook {
    /// The server answers the shell's direct call.
    pub direct: bool,
    /// The app's page and the API's health come along the window's path.
    pub through: bool,
    pub build: Option<String>,
    pub window: Window,
}

/// The till's window at a look.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Window {
    /// Not open: a person closed it, or nothing opened it in this run.
    #[default]
    Absent,
    /// The last try to open it made none.
    NotMade,
    /// Open, its page not loaded.
    Loading,
    Loaded,
}

/// One device now.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeviceLook {
    pub id: String,
    /// It has a port set.
    pub port: bool,
    pub port_shown: bool,
    pub registered: bool,
    /// Another holder has it: a tab, another till, another program on its port.
    pub elsewhere: bool,
    /// The hub says that it is not this till's any more.
    pub unassigned: bool,
    /// Its bridge cannot be made for a reason that is not the version's (the hub's own, or a port that does
    /// not open): the reason's word.
    pub refused: Option<&'static str>,
    /// It answered a command under this version.
    pub answered: bool,
    /// Commands in a row it left unanswered since it last answered, whoever asked.
    pub silent: u32,
    /// The asks of a person among them (`ONE_ASK_SECS`), on a hub that marks its own.
    pub asks: u32,
}

#[derive(Debug, Clone, Default)]
pub struct Looks {
    pub page: PageLook,
    /// `None`: the hub has not said which devices are this till's.
    pub devices: Option<Vec<DeviceLook>>,
    /// Why the hub has not said it, where that is the hub's own fault.
    pub unread: Option<&'static str>,
}

/// One check's answer, as the report says it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Said {
    Passed,
    Failed,
    NotMade,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checked {
    pub result: Said,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checks {
    pub page: Checked,
    pub bridge: Checked,
    pub printer: Checked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceChecked {
    pub id: String,
    pub bridge: Checked,
    pub printer: Checked,
}

/// The four verdicts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// Every check passed, or cannot be made for good (`no_device`, `no_port`): the trial ends.
    Proven,
    /// A check failed: the till goes back.
    Back,
    /// Proven but for the printer, which is off or unplugged: X's installer stays.
    PrinterOwed,
    /// A check could not be made in 15 minutes: Y and X's installer stay, and a person is told.
    Held,
}

/// `updateCheck` on `PUT /api/desktop/v1/self`: a verdict, said until the hub acknowledged its `id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCheck {
    pub id: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
    pub at: String,
    pub outcome: Outcome,
    pub checks: Checks,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<DeviceChecked>,
}

/// `updateTrial` on every report from the first one under a version on trial until its verdict: the hub
/// keeps a hold with no turn until then. No acknowledgement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateTrial {
    pub version: String,
    /// The shell's time of the install.
    pub since: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
}

/// At most so many devices on the report (the contract's bound; one more would lose the whole report).
const DEVICES_MAX: usize = 16;

/// The trial of the version that runs, until it is proven.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Trial {
    pub version: String,
    /// The version a way back goes to.
    pub from: String,
    pub turn: Option<String>,
    /// The first start of the trial that reached its page.
    pub began: Moment,
    /// The machine booted since: from here the uptime counts for nothing kept before.
    pub booted: bool,
    /// What X left, if it can be held against this version.
    pub before: Option<Snapshot>,
    /// What passed stays passed, across a restart too.
    pub page: bool,
    pub bridges: Vec<String>,
    pub printers: Vec<String>,
    pub outcome: Option<Outcome>,
}

/// `update-check.json`. ⚠ A file of its own: a shell from before B57 rewrites the files it knows and
/// drops every field it does not. Fields are added here, never renamed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CheckState {
    pub snapshot: Option<Snapshot>,
    pub trial: Option<Trial>,
    /// The verdict the hub has not acknowledged.
    pub report: Option<UpdateCheck>,
    /// Answered reports that carried it, without its acknowledgement.
    pub unheard: u32,
    /// The last verdict the hub acknowledged: its id names the way back it starts (step 3).
    #[serde(default)]
    pub heard: Option<UpdateCheck>,
}

/// What this run of the shell has watched. ⚠ Never kept: a failure is watched without a break.
#[derive(Debug, Default)]
pub struct Watch {
    started: Option<i64>,
    last: Option<i64>,
    failing: HashMap<String, i64>,
    /// The reason each check last could not be made for.
    why: HashMap<String, &'static str>,
}

impl Watch {
    /// A look at `mono` (seconds of a clock that never goes back).
    fn look(&mut self, mono: i64) {
        if self.last.is_some_and(|l| mono - l > GAP_SECS) {
            *self = Self::default();
        }
        self.started.get_or_insert(mono);
        self.last = Some(mono);
    }

    fn window_over(&self, mono: i64) -> bool {
        self.started.is_some_and(|s| mono - s >= WINDOW_SECS)
    }

    /// `key` fails at this look: failed once it did so for the whole window.
    fn fails(&mut self, key: &str, mono: i64) -> Answer {
        let since = *self.failing.entry(key.to_string()).or_insert(mono);
        if mono - since >= WINDOW_SECS {
            Answer::Failed
        } else {
            Answer::Watched
        }
    }

    fn not_made(&mut self, key: &str, why: &'static str) -> Answer {
        self.failing.remove(key);
        self.why.insert(key.to_string(), why);
        Answer::NotMade(why)
    }

    fn passed(&mut self, key: &str) -> Answer {
        self.failing.remove(key);
        Answer::Passed
    }
}

/// A check's answer at one look.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answer {
    Passed,
    NotMade(&'static str),
    /// It fails now, and not yet for the whole window.
    Watched,
    Failed,
}

/// What a check that is not made does to the verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    /// It will not change: no hindrance to `proven`.
    ForGood,
    /// The printer is off or unplugged, or nobody asked it.
    Printer,
    /// It may change (or never will, `server_changed`): asked again until the verdict is `held`.
    AskedAgain,
}

fn class(why: &str) -> Class {
    match why {
        reason::NO_DEVICE | reason::NO_PORT => Class::ForGood,
        reason::PORT_GONE | reason::SILENT_BEFORE | reason::NOT_ASKED | reason::UNANSWERED => Class::Printer,
        _ => Class::AskedAgain,
    }
}

/// The verdict of one look, with what each check said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Judged {
    pub outcome: Option<Outcome>,
    pub checks: Checks,
    pub devices: Vec<DeviceChecked>,
}

/// One look at the three checks, and the verdict if there is one. What passed is kept on `trial`.
pub fn judge(trial: &mut Trial, watch: &mut Watch, looks: &Looks, now: Moment, mono: i64) -> Judged {
    watch.look(mono);
    let since = trial.before.as_ref().map_or(trial.began, |b| b.taken);
    let past = elapsed(since, now, trial.booted) >= HOLD_SECS;
    // What worked under X, only while that was minutes ago.
    let recent = within(HOLD_SECS, since, now, trial.booted);
    let before = trial.before.clone().filter(|_| recent);
    // The printer's own hour from the install: a printer switched off for the night did not fail under Y.
    let this_hour = within(ANSWERED_SECS, since, now, trial.booted);

    let page = page_answer(trial, watch, &looks.page, before.as_ref(), mono);
    let away = !looks.page.direct && !looks.page.through;
    let mut each: Vec<(String, Answer, Answer)> = Vec::new();
    let listed: Vec<DeviceLook> = match &looks.devices {
        Some(d) => d.clone(),
        // Not said yet: the devices X had, none of them registered.
        None => {
            let had = trial.before.iter().flat_map(|b| &b.devices);
            had.map(|d| DeviceLook { id: d.id.clone(), port: true, port_shown: true, refused: looks.unread, ..Default::default() }).collect()
        }
    };
    for d in &listed {
        let had = before.as_ref().and_then(|b| b.devices.iter().find(|b| b.id == d.id));
        let bridge = bridge_answer(trial, watch, d, had, away, mono);
        let under_x = trial.before.as_ref().and_then(|b| b.devices.iter().find(|b| b.id == d.id)).cloned();
        let printer = printer_answer(trial, watch, d, under_x.as_ref(), this_hour, bridge, mono);
        each.push((d.id.clone(), bridge, printer));
    }
    let bridge = if looks.devices.is_none() && each.is_empty() {
        watch.not_made("bridge", if away { reason::SERVER_AWAY } else { looks.unread.unwrap_or(reason::NOT_BEFORE) })
    } else {
        together(each.iter().map(|e| e.1))
    };
    let printer = if each.is_empty() { bridge } else { together(each.iter().map(|e| e.2)) };

    let all: Vec<Answer> = std::iter::once(page).chain(each.iter().flat_map(|e| [e.1, e.2])).chain([bridge]).collect();
    let is = |c: Class| all.iter().any(|a| matches!(a, Answer::NotMade(w) if class(w) == c));
    let watched_printer = each.iter().any(|e| e.2 == Answer::Watched && e.1 == Answer::Passed);
    let watched = page == Answer::Watched || each.iter().any(|e| e.1 == Answer::Watched);
    let over = watch.window_over(mono);
    let outcome = if all.contains(&Answer::Failed) {
        Some(Outcome::Back)
    } else if is(Class::AskedAgain) || watched {
        (past && over).then_some(Outcome::Held)
    } else if watched_printer {
        (past && over).then_some(Outcome::PrinterOwed)
    } else if is(Class::Printer) {
        over.then_some(Outcome::PrinterOwed)
    } else {
        Some(Outcome::Proven)
    };
    let say = |key: &str, a: Answer| checked(a, watch.why.get(key).copied());
    Judged {
        outcome,
        checks: Checks { page: say("page", page), bridge: say("bridge", bridge), printer: say("printer", printer) },
        devices: each
            .iter()
            .map(|(id, b, p)| DeviceChecked { id: id.clone(), bridge: say(&format!("bridge {id}"), *b), printer: say(&format!("printer {id}"), *p) })
            .collect(),
    }
}

/// An answer as it is said. One still watched is *not made*, never `failed`, with its last reason.
fn checked(a: Answer, last: Option<&'static str>) -> Checked {
    let (result, reason) = match a {
        Answer::Passed => (Said::Passed, None),
        Answer::Failed => (Said::Failed, None),
        Answer::NotMade(w) => (Said::NotMade, Some(w).filter(|w| !w.is_empty())),
        Answer::Watched => (Said::NotMade, last),
    };
    Checked { result, reason: reason.map(str::to_string) }
}

/// The devices' answers as one: the one that weighs most.
fn together(answers: impl Iterator<Item = Answer>) -> Answer {
    let weight = |a: &Answer| match a {
        Answer::Failed => 6,
        Answer::Watched => 5,
        Answer::NotMade(w) if class(w) == Class::AskedAgain => 4,
        Answer::NotMade(w) if class(w) == Class::Printer => 3,
        Answer::Passed => 2,
        Answer::NotMade(_) => 1,
    };
    answers.max_by_key(weight).unwrap_or(Answer::NotMade(reason::NO_DEVICE))
}

fn page_answer(trial: &mut Trial, watch: &mut Watch, look: &PageLook, before: Option<&Snapshot>, mono: i64) -> Answer {
    const KEY: &str = "page";
    if trial.page {
        return watch.passed(KEY);
    }
    if !look.direct && !look.through {
        return watch.not_made(KEY, reason::SERVER_AWAY);
    }
    // ⚠ Whatever came of the page: a till whose server changed under it has nothing to compare with.
    // By the snapshot itself, not by its age: the server it names is not the one that answers.
    if trial.before.as_ref().is_some_and(|b| b.server_build.is_some() && b.server_build != look.build) {
        return watch.not_made(KEY, reason::SERVER_CHANGED);
    }
    // By the snapshot itself here too: past its minutes a window still not open has shown no page either.
    let was_open = trial.before.as_ref().is_some_and(|b| b.window);
    match look.window {
        Window::Absent if look.through && was_open => return watch.not_made(KEY, reason::WINDOW_CLOSED),
        Window::Absent | Window::Loaded if look.through => {
            trial.page = true;
            return watch.passed(KEY);
        }
        _ => {}
    }
    if !look.direct {
        return watch.not_made(KEY, reason::SERVER_AWAY);
    }
    let worked = before.is_some_and(|b| if look.through { b.window } else { b.page });
    if !worked {
        return watch.not_made(KEY, reason::NOT_BEFORE);
    }
    watch.fails(KEY, mono)
}

fn bridge_answer(trial: &mut Trial, watch: &mut Watch, d: &DeviceLook, had: Option<&DeviceBefore>, away: bool, mono: i64) -> Answer {
    let key = format!("bridge {}", d.id);
    if d.registered && !trial.bridges.contains(&d.id) {
        trial.bridges.push(d.id.clone());
    }
    if trial.bridges.contains(&d.id) {
        return watch.passed(&key);
    }
    let was = had.is_some_and(|h| h.registered);
    let why = if d.unassigned {
        reason::NO_DEVICE
    } else if !d.port {
        reason::NO_PORT
    } else if d.elsewhere {
        reason::HELD_ELSEWHERE
    } else if !d.port_shown && !had.is_some_and(|h| h.registered && !h.port_shown) {
        // (a port that worked under X without being listed says nothing by not being listed)
        reason::PORT_GONE
    } else if away {
        reason::SERVER_AWAY
    } else if let Some(refused) = d.refused {
        refused
    } else if !was {
        reason::NOT_BEFORE
    } else {
        return watch.fails(&key, mono);
    };
    watch.not_made(&key, why)
}

/// `had`: the device under X; `this_hour`: X's snapshot is less than an hour old.
fn printer_answer(trial: &mut Trial, watch: &mut Watch, d: &DeviceLook, had: Option<&DeviceBefore>, this_hour: bool, bridge: Answer, mono: i64) -> Answer {
    let key = format!("printer {}", d.id);
    if d.answered && !trial.printers.contains(&d.id) {
        trial.printers.push(d.id.clone());
    }
    if trial.printers.contains(&d.id) {
        return watch.passed(&key);
    }
    match bridge {
        Answer::Passed => {}
        // Not made because the bridge's was not: for the bridge's reason, and none where it failed.
        Answer::NotMade(why) => return watch.not_made(&key, why),
        Answer::Watched => return Answer::Watched,
        Answer::Failed => {
            watch.failing.remove(&key);
            return Answer::NotMade("");
        }
    }
    // It registered and is off the hub now: nothing reaches it, so its silence is not watched.
    if !d.registered {
        return watch.not_made(&key, if d.port_shown { reason::NOT_ASKED } else { reason::PORT_GONE });
    }
    // The port went after the registration (a printer on USB switched off): what fails now is its cable.
    if !d.port_shown && had.is_some_and(|h| h.port_shown) {
        return watch.not_made(&key, reason::PORT_GONE);
    }
    // ⚠ A device silent under X never sends a till back, however often it is asked: it is off.
    if !had.is_some_and(|h| h.answered_secs_ago.is_some_and(|s| s < ANSWERED_SECS)) {
        return watch.not_made(&key, reason::SILENT_BEFORE);
    }
    if d.silent == 0 {
        return watch.not_made(&key, reason::NOT_ASKED);
    }
    // ⚠ Rule 10: only what a person asked counts, and only within the hour. The hub asks by itself after
    // every registration, and a printer switched off after the day's report answers none of it.
    if d.asks == 0 || !this_hour {
        return watch.not_made(&key, reason::UNANSWERED);
    }
    match watch.fails(&key, mono) {
        // The whole window, but too few asks to call it silent.
        Answer::Failed if d.asks < SILENT_ASKS => Answer::Watched,
        a => a,
    }
}

/// May the verdict go from `from` to `to`? ⚠ `proven` and `back` are the last word, and a verdict
/// `held` never becomes `back`: past the 15 minutes nothing worked "minutes ago".
pub fn moves(from: Option<Outcome>, to: Outcome) -> bool {
    match from {
        None => true,
        Some(Outcome::Held) => matches!(to, Outcome::Proven | Outcome::PrinterOwed),
        Some(Outcome::PrinterOwed) => matches!(to, Outcome::Proven | Outcome::Back),
        Some(Outcome::Proven | Outcome::Back) => false,
    }
}

impl CheckState {
    /// `running` reached its page on trial (`from`: the version a way back goes to): its trial, begun
    /// now or gone on with. ⚠ A snapshot of another version, or one that is not minutes old, is none.
    pub fn begin(&mut self, running: &str, from: &str, turn: Option<&str>, now: Moment) -> &mut Trial {
        if !self.trial.as_ref().is_some_and(|t| same_version(&t.version, running)) {
            let before = self.snapshot.take().filter(|s| same_version(&s.to, running) && within(HOLD_SECS, s.taken, now, false));
            self.trial = Some(Trial {
                version: running.to_string(),
                from: from.to_string(),
                turn: before.as_ref().and_then(|b| b.turn.clone()),
                began: now,
                booted: before.as_ref().is_some_and(|b| b.taken.uptime > now.uptime),
                before,
                ..Default::default()
            });
        }
        let t = self.trial.as_mut().expect("begun just above");
        // ⚠ Kept from the first look after a boot: the uptime grows past the kept one in time.
        let last = t.before.as_ref().map_or(t.began, |b| b.taken);
        t.booted |= last.uptime > now.uptime || t.began.uptime > now.uptime;
        if let Some(turn) = turn {
            t.turn = Some(turn.to_string());
        }
        t
    }

    /// No trial any more: the version is proven, or the till goes back from it. The one there was.
    pub fn over(&mut self) -> Option<Trial> {
        self.trial.take()
    }

    /// A look's verdict, if it is a new one: kept, and owed to the hub under an id of its own.
    pub fn take(&mut self, judged: &Judged, turn: Option<&str>, id: String, at: String) -> Option<Outcome> {
        let t = self.trial.as_mut()?;
        let to = judged.outcome.filter(|to| moves(t.outcome, *to))?;
        t.outcome = Some(to);
        if let Some(turn) = turn {
            t.turn = Some(turn.to_string());
        }
        self.report = Some(UpdateCheck {
            id,
            version: t.version.clone(),
            from: Some(t.from.clone()).filter(|f| !f.is_empty()),
            turn: t.turn.clone(),
            at,
            outcome: to,
            checks: judged.checks.clone(),
            devices: judged.devices.iter().take(DEVICES_MAX).cloned().collect(),
        });
        self.unheard = 0;
        Some(to)
    }

    /// What a report says while `running` is on trial with no verdict: also before its page came up, when
    /// no trial is begun yet (`started`: this start, for a version whose install nothing here dates).
    pub fn trial_word(&self, running: &str, turn: Option<&str>, started: i64) -> Option<UpdateTrial> {
        let trial = self.trial.as_ref().filter(|t| same_version(&t.version, running));
        if trial.is_some_and(|t| t.outcome.is_some()) {
            return None;
        }
        let left = trial.and_then(|t| t.before.as_ref()).or(self.snapshot.as_ref()).filter(|s| same_version(&s.to, running));
        let since = left.map(|s| s.taken.at).or(trial.map(|t| t.began.at)).unwrap_or(started);
        let turn = turn.map(str::to_string).or_else(|| trial.and_then(|t| t.turn.clone())).or_else(|| left.and_then(|s| s.turn.clone()));
        let since = chrono::DateTime::from_timestamp(since, 0).unwrap_or_default().to_rfc3339();
        Some(UpdateTrial { version: running.to_string(), since, turn })
    }

    /// The hub has the verdict `back` of `running`, and the till keeps no turn (`has_turn`): its id, which the
    /// first question of its way back names (step 3; row 71: a hold the hub kept is answered by its name).
    /// ⚠ Never before the hub has it: it orders none for a verdict it does not know.
    pub fn asks_for_the_way_back(&self, running: &str, has_turn: bool) -> Option<String> {
        let back = |t: &Trial| same_version(&t.version, running) && t.outcome == Some(Outcome::Back);
        if has_turn || self.report.is_some() || !self.trial.as_ref().is_some_and(back) {
            return None;
        }
        self.heard.as_ref().filter(|c| c.outcome == Outcome::Back && same_version(&c.version, running)).map(|c| c.id.clone())
    }

    /// `back_not_due`: the hub does not know the verdict it acknowledged. Said again, then asked again.
    pub fn say_again(&mut self) {
        if self.report.is_none() {
            self.report = self.heard.take();
        }
    }

    /// The verdict the next report carries. ⚠ Not while its turn's `started` is unheard (`waits_for`):
    /// the hub gives a turn back only from `started`.
    pub fn to_say(&self, waits_for: Option<&str>) -> Option<UpdateCheck> {
        self.report.clone().filter(|r| waits_for.is_none() || r.turn.as_deref() != waits_for)
    }

    /// An answered report that carried `sent`: `ack` is the id the hub says it stored. The verdict
    /// acknowledged, if this did it.
    pub fn heard(&mut self, sent: &UpdateCheck, ack: Option<&str>) -> Option<UpdateCheck> {
        if self.report.as_ref().is_none_or(|r| r.id != sent.id) {
            return None;
        }
        if ack == Some(sent.id.as_str()) {
            self.unheard = 0;
            self.heard = self.report.take();
            return self.heard.clone();
        }
        self.unheard = self.unheard.saturating_add(1);
        None
    }

    /// The contract's rule 5: the hub is from before B57 (it answered and acknowledged nothing), and the
    /// verdict is `printer_owed`: `verdict: passed` without `printerAnswered` ends the turn it holds.
    /// ⚠ Never for `held`: that hub would hand the version to a second till.
    pub fn passes_on_old_hub(&self) -> Option<String> {
        let r = self.report.as_ref().filter(|r| self.unheard >= OLD_HUB_REPORTS && r.outcome == Outcome::PrinterOwed)?;
        r.turn.clone()
    }

    /// Is the verdict due on a report of its own, `secs` after the last one that carried it?
    pub fn due(&self, secs: Option<u64>) -> bool {
        let every = if self.unheard < OLD_HUB_REPORTS * 2 { crate::update::SAY_AGAIN_SECS } else { SLOW_AGAIN_SECS };
        self.report.is_some() && secs.is_none_or(|s| s >= every)
    }
}

/// Whether a newer version waits for the running one's check: an ask that says what the till runs would
/// pass that version before it. ⚠ Only once its page is up: without it no check is made and no verdict
/// comes, and the newer version may be its fix.
pub fn holds_an_update(page_up: bool, undecided: bool) -> bool {
    page_up && undecided
}

/// `CheckState::trial_word` from the files in `dir`, for a report made without the app: the start
/// guard's, and the word before an installer.
pub fn trial_word_in(dir: &Path, running: &str, now: i64) -> Option<UpdateTrial> {
    if !crate::update::read_state(&crate::update::state_path(dir)).on_trial(running) {
        return None;
    }
    let turn = crate::update::read_turn(&crate::update::turn_path(dir)).turn_of(running);
    read(&path_in(dir)).trial_word(running, turn.as_deref(), now)
}

/// The start guard found `running` put on trial anew: another version was proven here since, so what an
/// earlier trial of it left is not this one's (a till gone back, and the version installed again by hand).
/// ⚠ Before the app starts: it reads the file once (`HERE`).
pub fn begins_anew(dir: &Path) -> Result<(), String> {
    let path = path_in(dir);
    let mut s = read(&path);
    if s.over().is_some() {
        save(&path, &s)?;
    }
    Ok(())
}

/// The id of one saying of a verdict.
pub fn new_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}

pub fn path_in(dir: &Path) -> PathBuf {
    dir.join("update-check.json")
}

/// ⚠ An unreadable file is an empty state, as the updater's own is: the checks are then *not made*.
pub fn read(path: &Path) -> CheckState {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// The state as this process has it. ⚠ In memory too: with a disk that takes nothing the verdict must
/// still come, or the turn would be held for it for good.
static HERE: Mutex<Option<CheckState>> = Mutex::new(None);

/// Save the state whole. The error: it is not on disk.
pub fn save(path: &Path, state: &CheckState) -> Result<(), String> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    let saved = serde_json::to_string_pretty(state).map_err(std::io::Error::other).and_then(|text| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    });
    saved.map_err(|e| format!("the update's check is not kept: {e}"))
}

/// Change this app's state, one change at a time, and save it: what `change` returned, and whether it is
/// on disk.
pub fn change<R>(app: &tauri::AppHandle, change: impl FnOnce(&mut CheckState) -> R) -> (R, Result<(), String>) {
    let mut here = HERE.lock().unwrap_or_else(|p| p.into_inner());
    let path = crate::paths::local_dir(app).map(|d| path_in(&d));
    let state = here.get_or_insert_with(|| path.as_ref().map(|p| read(p)).unwrap_or_default());
    let before = state.clone();
    let out = change(state);
    let saved = if *state == before { Ok(()) } else { path.and_then(|p| save(&p, state)) };
    (out, saved)
}

#[cfg(test)]
#[path = "check_tests.rs"]
mod tests;
