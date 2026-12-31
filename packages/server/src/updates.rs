//! When this master takes an update (FR-20.20, plan step P1-8c): the supervisor's half.
//!
//! The supervisor runs as the service account, and decides WHEN. The helper (SYSTEM/root) decides
//! WHAT: it fetches the offer itself, downloads and verifies the bundle, and switches. The supervisor
//! never names a file or a version the helper acts on: it wakes the helper, and answers its questions
//! (the gate, a node token, the egress the helper downloads through).
//!
//! - **The window:** `UPDATE_WINDOW` (`config/api.env`), by default 22:00–06:00 site time (the
//!   machine's own clock and zone).
//! - **Never under a till:** no POS session open, no fiscal command in flight, by the API's own
//!   account. An API that cannot say is a till that may be busy.
//! - **Never under a till in its turn** (B56, row 84): while a till holds its turn (the API's
//!   `tillTurn`), for at most 15 minutes from its install; shut when the API cannot say.
//! - **Not right after the network changed** (10 minutes): a DHCP renewal or a VPN coming up is a
//!   poor moment to download a few hundred megabytes.
//! - **Seven windows blocked by open sessions raise an alarm** (status and the health frame), and
//!   nothing is forced.
//! - `UPDATE_AUTO=off` turns automatic updates off; an update from a file (`update apply`) still
//!   works (the plan's kill switch).
//! - **A SUPTO version waits for its declaration** (FR-20.50, P3-8c, `supto.rs`): the helper is not
//!   woken for it, and the status says which version waits (`suptoWaiting`, an alarm on lgrai.app).
//! - ⚠ The supervisor is not a trust boundary for the update itself: everything it says the helper
//!   checks again or does not need (the bytes' signatures, the version inside them).
//! - **An attempt that failed says so** (#952): the helper records its last attempt
//!   (`update/last-attempt.json`), and while it failed for the version offered, and the helper has
//!   not been woken for it since, the state is `failing`, with the error and the next try. Never
//!   `installing`, which holds the night's restart for libraries (`night_restart.rs`).
//! - **Settled** (B46, FR-20.123): a confirmed version keeps the way back to the version before open
//!   for seven days on which it ran (`install.rs#WayBack`). The supervisor wakes the helper once for
//!   each date not yet counted ([`day_to_count`]), and the helper counts it and settles the version on
//!   the last. Meanwhile no newer version is woken for, and the status (`wayBack`, beside `reason`)
//!   and the frame to the cloud say until when.
//! - **A till below the release's desktop line** (B47, FR-20.126): the gate reads the fifth line of
//!   the version's signed `HOME.json` (`install.rs#ReleaseLines`), the oldest desktop app it needs,
//!   once that version is on disk, and keeps it for its offer: while a till registered to the server
//!   and not revoked runs below it (the API's `desktopApps`), the gate is closed by that till, and
//!   each such window counts toward the alarm, the till named ([`desktop_line`], [`tills_below`]).
//! - **Two gates** (FR-20.137, row 95), and only under a supervisor that says it knows the restart that follows a
//!   handover ([`RESTART_THAT_FOLLOWS`]; none does before B54, and there is the restart's gate alone then): the restart's, and
//!   the handover's, which asks for no closed till and asks for memory for a second API ([`Gates`]). The helper is
//!   woken at the gate of the kind it chose for the version, at either before it chose ([`wake_gate`]).
//! - **The mark of a switch or of a way back** (B47, row 21): while the update state marks an attempt
//!   this supervisor runs, or a way back a person asked, the supervisor wakes the helper whenever none
//!   runs, so a helper ended inside a watch takes it up again ([`mark_wake_due`]).

use crate::birth::Process;
use crate::install::{self, LastAttempt, Root, UpdateState};
use crate::restart_that_follows as follows;
use crate::serving::Serving;
use crate::supervisor::{Registrar, Supervisor};

use crate::version;
use anyhow::{Context, Result};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The API's control socket and its secret (`Supervisor::api_control`).
type ApiControl = Option<(PathBuf, String)>;
/// `Supervisor::second_api`.
type SecondApi = Option<std::result::Result<(), String>>;

/// How often the supervisor looks.
pub const TICK: Duration = Duration::from_secs(5 * 60);
/// How often it asks global for the offer.
const OFFER_EVERY: Duration = Duration::from_secs(60 * 60);
/// How long after a network change it waits.
const NETWORK_SETTLE: Duration = Duration::from_secs(10 * 60);
/// How often it wakes the helper for the same version: a helper that refuses (a signature, a
/// download) is not asked every five minutes.
const WAKE_EVERY: Duration = Duration::from_secs(60 * 60);
/// FR-20.20: windows blocked by open sessions before the alarm.
pub const ALARM_WINDOWS: usize = 7;
/// B47: how often the supervisor looks at the update state's mark ([`mark_wake_due`]).
const MARK_LOOK: Duration = Duration::from_secs(15);
/// B47: how often it wakes the helper for a mark that stands: a wake while a run goes on starts none
/// (systemd merges it, the SCM starts only a stopped service), and a run that ends with the mark still
/// standing is not started again at once.
pub const MARK_WAKE_EVERY: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub auto: bool,
    /// Minutes since local midnight: [start, end), wrapping midnight when end <= start.
    pub window: (u32, u32),
}

impl Default for Settings {
    fn default() -> Self {
        Self { auto: true, window: (22 * 60, 6 * 60) }
    }
}

fn hhmm(s: &str) -> Option<u32> {
    let (h, m) = s.trim().split_once(':')?;
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

impl Settings {
    pub fn from_operator(operator: &std::collections::BTreeMap<String, String>) -> Result<Self> {
        let auto = match operator.get("UPDATE_AUTO").map(|v| v.trim().to_ascii_lowercase()) {
            None => true,
            Some(v) if ["on", "true", "1", "yes", ""].contains(&v.as_str()) => true,
            Some(v) if ["off", "false", "0", "no"].contains(&v.as_str()) => false,
            Some(v) => anyhow::bail!("UPDATE_AUTO={v} is neither on nor off"),
        };
        Ok(Self { auto, window: window_from_operator(operator)? })
    }
}

/// `UPDATE_WINDOW` (`HH:MM-HH:MM`, the machine's local time), 22:00–06:00 when unset: when an update
/// installs, and when the server restarts itself for a library a security update replaced (#370).
pub fn window_from_operator(operator: &std::collections::BTreeMap<String, String>) -> Result<(u32, u32)> {
    match operator.get("UPDATE_WINDOW").map(|v| v.trim()).filter(|v| !v.is_empty()) {
        None => Ok(Settings::default().window),
        Some(w) => {
            let (a, b) = w.split_once('-').with_context(|| format!("UPDATE_WINDOW={w} is not HH:MM-HH:MM"))?;
            match (hhmm(a), hhmm(b)) {
                (Some(a), Some(b)) if a != b => Ok((a, b)),
                _ => anyhow::bail!("UPDATE_WINDOW={w} is not HH:MM-HH:MM with two different times"),
            }
        }
    }
}

/// Is `minutes` (since local midnight) inside the window?
pub fn in_window(minutes: u32, (start, end): (u32, u32)) -> bool {
    if start < end {
        (start..end).contains(&minutes)
    } else {
        minutes >= start || minutes < end
    }
}

/// The day a window began on: the night of the 25th, after midnight, is still the 25th's window.
pub fn window_day(date: time::Date, minutes: u32, (start, end): (u32, u32)) -> Option<time::Date> {
    if !in_window(minutes, (start, end)) {
        return None;
    }
    if start > end && minutes < end {
        date.previous_day()
    } else {
        Some(date)
    }
}

/// The local date and the minutes since local midnight, by the machine's own clock and zone.
pub fn local_now() -> Option<(time::Date, u32)> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        // SAFETY: GetLocalTime fills the struct it is given.
        let st = unsafe {
            let mut st = std::mem::zeroed();
            GetLocalTime(&mut st);
            st
        };
        let date = time::Date::from_calendar_date(st.wYear as i32, time::Month::try_from(st.wMonth as u8).ok()?, st.wDay as u8).ok()?;
        Some((date, st.wHour as u32 * 60 + st.wMinute as u32))
    }
    #[cfg(unix)]
    {
        // SAFETY: localtime_r writes the struct it is given; `now` outlives the call.
        let tm = unsafe {
            let now = libc::time(std::ptr::null_mut());
            let mut tm: libc::tm = std::mem::zeroed();
            if libc::localtime_r(&now, &mut tm).is_null() {
                return None;
            }
            tm
        };
        let date = time::Date::from_calendar_date(tm.tm_year + 1900, time::Month::try_from((tm.tm_mon + 1) as u8).ok()?, tm.tm_mday as u8).ok()?;
        Some((date, tm.tm_hour as u32 * 60 + tm.tm_min as u32))
    }
}

/// Whether an update may be installed now, and if not why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Gate {
    Open,
    /// `busy`: closed by a till (counts toward the alarm), not by the clock or the settings. `by`: what an owner does about it.
    Closed { reason: String, busy: bool, by: By },
}

/// FR-20.146: what kept a maintenance window from an update, by the one thing its owner does about it ([`what_to_do`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// A till left open.
    Tills,
    /// A till whose desktop app is older than the version needs.
    Desktop,
    /// No backup could be made.
    Backup,
    /// FR-20.150: a backup was at work, or a restore, which every update waits for.
    BackupRuns,
    /// FR-20.150: and it has run for longer than any does ([`BACKUP_HANGS`]), or one held the night before too (#1883).
    BackupHangs,
    /// #1883: the backup before the update was not made: its folder does not answer.
    BackupFolder,
    /// `UPDATE_AUTO=off`.
    Off,
    /// The API gave no answer: said as any other, and weighs less than what is known.
    Silent,
    Other,
}

impl By {
    /// As the status says it (`inTheWay.by`): lgrai.app and the server's own page have words for each in every language.
    pub fn word(self) -> &'static str {
        match self {
            By::Tills => "tills",
            By::Desktop => "desktop",
            By::Backup => "backup",
            By::BackupRuns => "backupRuns",
            By::BackupHangs => "backupHangs",
            By::BackupFolder => "backupFolder",
            By::Off => "off",
            By::Silent | By::Other => "other",
        }
    }
}

/// The one thing the owner does, for the log and `lgr-server status`; `by` is [`By::word`]'s. `last_step`: what waits is the
/// restart that ends an update. ⚠ No restart installs an update that waits.
pub fn what_to_do(by: &str, last_step: bool) -> &'static str {
    match by {
        "tills" => "Close the tills at night",
        "desktop" => "Update the desktop app on that till, or revoke a till that is gone",
        "backup" => "Put right what the backup says: the rest follows by itself",
        "backupRuns" => "Move the backup to an hour outside the maintenance window, or make the window longer",
        "backupHangs" => "See that what the backup writes to answers, and restart the server at a quiet moment: that ends the backup, and the next one is made at its hour",
        "backupFolder" => "Turn on the device the backup folder is on, or connect it again: the update is tried again the next night",
        "off" => "Turn automatic updates on, or restart the server at a quiet moment",
        _ if last_step => "Restart the server at a quiet moment",
        _ => "Restart the server at a quiet moment: the update then installs by itself at night, once nothing is in its way",
    }
}

/// What was in the way at one look. `weight`: within one night the heavier is kept, a try that failed (3) over a till (2) over
/// an API that gave no answer (1) over the rest (0): with the gate open once that night, a till at another hour was not what
/// kept the window; and a till left open all night is, though one look at its end had no answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cause {
    pub by: By,
    pub why: String,
    pub weight: u8,
}

impl Cause {
    pub fn failed(by: By, why: impl Into<String>) -> Self {
        Cause { by, why: why.into(), weight: FAILED }
    }
}
/// The weight of a try that failed.
const FAILED: u8 = 3;
/// The weight of a till, and of all else that is known to be at work.
const BUSY: u8 = 2;

impl Gate {
    fn closed(reason: impl Into<String>) -> Self {
        Gate::Closed { reason: reason.into(), busy: false, by: By::Other }
    }
    fn busy(by: By, reason: impl Into<String>) -> Self {
        Gate::Closed { reason: reason.into(), busy: true, by }
    }

    /// What shut it.
    pub fn cause(&self) -> Option<Cause> {
        match self {
            Gate::Open => None,
            Gate::Closed { reason, busy, by } => Some(Cause {
                by: *by,
                why: reason.clone(),
                weight: match (busy, by) {
                    (false, _) => 0,
                    (true, By::Silent) => 1,
                    (true, _) => BUSY,
                },
            }),
        }
    }
}

/// FR-20.137 (row 86): the word of the supervisor's status that it knows the restart that follows a handover
/// (`restart_that_follows.rs`). The helper hands over only under a supervisor that says it.
pub const RESTART_THAT_FOLLOWS: &str = "restartThatFollows";

/// FR-20.137: both gates, as they are now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gates {
    pub restart: Gate,
    /// The handover's; None: this supervisor makes none. `Err`: every question but the last is answered, and there is
    /// too little memory for a second API, so the version is switched to by a restart (row 4).
    pub handover: Option<std::result::Result<Gate, String>>,
}

impl Gates {
    fn of(f: &GateFacts, second_api: Option<std::result::Result<(), String>>) -> Self {
        let Some(memory) = second_api else { return Self { restart: gate(f), handover: None } };
        // FR-20.150: a drain waits for a backup no longer than its five seconds, and a restart's stop cuts it: each waits for it
        // before it begins.
        let backup = f.backups.map(|secs| backup_at_work(secs, f.backups_again));
        let handover = match (asked(f, false), &backup) {
            (Gate::Open, Some(shut)) => Ok(shut.clone()),
            (Gate::Open, None) => memory.map(|()| Gate::Open),
            (closed, _) => Ok(closed),
        };
        // Row 75: a restart's stop would cut a task. No till's doing, so it counts toward no alarm.
        let restart = match (gate(f), backup) {
            (Gate::Open, Some(shut)) => shut,
            (Gate::Open, None) if f.background_tasks > 0 => Gate::closed(format!("{} background task(s) running", f.background_tasks)),
            (restart, _) => restart,
        };
        Self { restart, handover: Some(handover) }
    }

    /// As the helper reads them (`update-context`, `update-gate`): `gate`, the restart's, which a helper from before
    /// the handover asks, and `handover` where there are two.
    fn write(&self, answer: &mut serde_json::Value) {
        answer["gate"] = gate_json(&self.restart);
        if let Some(h) = &self.handover {
            answer["handover"] = match h {
                Ok(gate) => gate_json(gate),
                Err(why) => serde_json::json!({ "open": false, "reason": why, "tooLittleMemory": true }),
            };
        }
    }
}

/// FR-20.137 (row 95): the gate the helper is woken at for a version, and that says whether a till kept a window from it:
/// the one of the kind it chose, either before it chose, and the restart's where memory refuses the handover. With
/// either, a window is a till's only when a till kept both shut.
pub fn wake_gate(gates: &Gates, prepared: Option<&install::Preparing>) -> Gate {
    let Some(Ok(handover)) = &gates.handover else { return gates.restart.clone() };
    match prepared {
        Some(p) if p.handover => handover.clone(),
        Some(_) => gates.restart.clone(),
        // The restart's asks all that the handover's asks: where both are shut, the handover's answer is true of both.
        None if gates.restart == Gate::Open => Gate::Open,
        None => handover.clone(),
    }
}

/// FR-20.150: from how long on a backup is said to hang, and what to do about it with it. It holds an update until it has held a
/// whole window (`night_restart.rs#held_a_window`), which is later.
const BACKUP_HANGS: u64 = 24 * 3600;

/// The gate a backup that has run for `secs` shuts. `again`: #1883, one held the night before to its end, so this is not one that
/// only came at a bad hour.
fn backup_at_work(secs: u64, again: bool) -> Gate {
    match (secs < BACKUP_HANGS, again) {
        (true, false) => Gate::busy(By::BackupRuns, "a backup is running"),
        (true, true) => Gate::busy(By::BackupHangs, "a backup is running, as in the night before, and does not end: it hangs"),
        (false, _) => Gate::busy(By::BackupHangs, format!("a backup has been running for {} hours: it hangs", secs / 3600)),
    }
}

/// #1883: a server that is off at night ends a backup that hangs, and the next one hangs anew: none is ever old enough to have held a
/// window. So after this many nights that a backup held, one is waited for no longer than a person's `update apply` waits.
const NIGHTS_A_BACKUP_HOLDS: usize = 2;
const A_BACKUP_MAY_TAKE: u64 = 30 * 60;

pub struct GateFacts {
    pub auto: bool,
    pub in_window: bool,
    pub network_changed_secs_ago: Option<u64>,
    pub pos_open: Option<u64>,
    pub fiscal_in_flight: Option<u64>,
    /// B47: the desktop app the version to install needs, and the tills below it; B47 mend 3 (F-E):
    /// `Err` naming the file when that version's `HOME.json` cannot be read.
    pub desktop: Option<std::result::Result<DesktopNeed, String>>,
    /// B56 (#1287, row 84): whether a till holds its turn, as the API says it (`tillTurn`); None when
    /// it cannot say.
    pub till_turn: Option<TillTurn>,
    /// The tasks a restart's stop would cut (`night_restart.rs#tasks_counted`). Asked only where there are two gates.
    pub background_tasks: usize,
    /// FR-20.150: for how many seconds the oldest backup at work has run, a restore and an upload too, but for the one taken before an
    /// update (`backups-in-work.ts`) and one that held a whole window. Asked only where there are two gates.
    pub backups: Option<u64>,
    /// #1883: a backup held a night before this one.
    pub backups_again: bool,
}

/// B56 (#1287, row 84): a till that holds its turn, and how long ago its install began (None: not
/// yet begun, or a yes with no install named). The gate waits for it, 15 minutes at most from that
/// install: the time the till's own check is kept to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TillTurn {
    pub held: bool,
    pub install_secs_ago: Option<u64>,
}

impl TillTurn {
    /// Whether it holds a gate now: the update's, and the night's restart for libraries.
    pub fn holds(&self) -> bool {
        self.held && self.install_secs_ago.is_none_or(|s| s < TILL_TURN_WAIT.as_secs())
    }
}

/// The API's background tasks that a restart waits for, by the night restart's rule (B44, row 60): one that ran through
/// the whole window before is left out.
fn tasks_running(api: &serde_json::Value, local: Option<(time::Date, u32)>, window: (u32, u32)) -> usize {
    crate::night_restart::tasks_counted(&secs_of(&api["backgroundTaskSecs"]), window_open(local, window))
}

/// FR-20.150: the oldest of the API's backups that an update waits for, by the same rule.
fn backups_running(api: &serde_json::Value, local: Option<(time::Date, u32)>, window: (u32, u32), past: Option<u64>) -> Option<u64> {
    let open = window_open(local, window);
    // An API from before it says none: its drain calls the handover off, as it did.
    secs_of(&api["backupsInWorkSecs"]).into_iter().filter(|secs| !crate::night_restart::held_a_window(*secs, open) && past.is_none_or(|past| *secs < past)).max()
}

/// How long each has run, as the API's status lists it.
pub fn secs_of(listed: &serde_json::Value) -> Vec<u64> {
    listed.as_array().into_iter().flatten().filter_map(|s| s.as_u64()).collect()
}

/// For how many seconds the window has been open; 0 outside it.
fn window_open(local: Option<(time::Date, u32)>, window: (u32, u32)) -> u64 {
    local.and_then(|(date, minutes)| crate::night_restart::night_of(date, minutes, window)).map_or(0, |(_, open)| open)
}

/// B56: how long the gate waits for a till in its turn, from that till's install.
pub const TILL_TURN_WAIT: Duration = Duration::from_secs(15 * 60);

/// B56: the API's `tillTurn`, or None when it does not say (an API that cannot read it, or none).
pub fn till_turn_from(api: &serde_json::Value) -> Option<TillTurn> {
    let t = &api["tillTurn"];
    Some(TillTurn { held: t["held"].as_bool()?, install_secs_ago: t["installSecsAgo"].as_u64() })
}

/// B47 (FR-20.126, row 30): the fifth line of the version to install, and the tills that run below it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopNeed {
    /// The version to install.
    pub release: String,
    /// The oldest desktop app it needs.
    pub need: String,
    /// The tills registered to the server and not revoked that run below it, by name
    /// ([`tills_below`]); None when the API cannot say which desktop app each till runs.
    pub below: Option<Vec<String>>,
}

/// Today's gate, the restart's.
pub fn gate(f: &GateFacts) -> Gate {
    asked(f, true)
}

/// The questions both gates ask, and whether a till is open, which the restart's asks alone.
fn asked(f: &GateFacts, closed_tills: bool) -> Gate {
    if !f.auto {
        return Gate::Closed { reason: "automatic updates are off (UPDATE_AUTO=off)".into(), busy: false, by: By::Off };
    }
    if !f.in_window {
        return Gate::closed("outside the maintenance window");
    }
    if let Some(s) = f.network_changed_secs_ago.filter(|&s| s < NETWORK_SETTLE.as_secs()) {
        return Gate::closed(format!("the network changed {} minutes ago", s / 60));
    }
    match if closed_tills { f.pos_open } else { Some(0) } {
        None => return Gate::busy(By::Silent, "the API cannot say whether a till is open"),
        Some(n) if n > 0 => return Gate::busy(By::Tills, format!("{n} POS session(s) open")),
        _ => {}
    }
    match f.fiscal_in_flight {
        None => return Gate::busy(By::Silent, "the API cannot say whether a fiscal command is in flight"),
        Some(n) if n > 0 => return Gate::busy(By::Other, "a fiscal command is in flight"),
        _ => {}
    }
    // B56 (row 84): a till in its turn holds the gate, 15 minutes at most from its install; shut, as
    // for a busy till, when the API cannot say.
    match f.till_turn {
        None => return Gate::busy(By::Silent, "the API cannot say whether a till holds its turn"),
        Some(t) if t.holds() => {
            return Gate::busy(By::Other, "a till is updating in its turn");
        }
        _ => {}
    }
    // B47: a till below the desktop app the version needs holds it, and counts toward the alarm.
    match &f.desktop {
        // B47 mend 3 (F-E): a line that cannot be read holds the gate, as busy, naming the file (as N2
        // refuses the helper's reads): never read as a release that needs nothing.
        Some(Err(why)) => Gate::busy(By::Other, format!("the desktop app the version to install needs is not known: {why}")),
        Some(Ok(DesktopNeed { release, need, below: None })) => {
            Gate::busy(By::Silent, format!("{release} needs desktop app {need} or newer, and the API cannot say which desktop app each till runs"))
        }
        Some(Ok(DesktopNeed { release, need, below: Some(below) })) if !below.is_empty() => Gate::busy(
            By::Desktop,
            format!("{release} needs desktop app {need} or newer, and {} run(s) older: update the desktop app there, or revoke a till that is gone", named(below)),
        ),
        _ => Gate::Open,
    }
}

/// B47 (FR-20.126): after a way back, the steps of a version gone back from that changed what data
/// means, as the API names them (`misread`, from the migration records each version gone back from
/// wrote): the version that runs may read their data in its own older meaning until the next update
/// applies them again. One line each, `id (applied by version): description`.
pub fn misread_lines(api: &serde_json::Value) -> Vec<String> {
    api["misread"]
        .as_array()
        .map(|steps| {
            steps
                .iter()
                .filter_map(|s| {
                    let id = s["id"].as_str()?;
                    let by = s["appVersion"].as_str().unwrap_or("?");
                    Some(match s["description"].as_str() {
                        Some(d) if !d.is_empty() => format!("{id} (applied by {by}): {d}"),
                        _ => format!("{id} (applied by {by})"),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// B47 (FR-20.126): a till registered to the server and not revoked, as the API names it in its
/// status (`desktopApps`): its name, and the desktop app it last said it runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Till {
    pub name: String,
    pub version: Option<String>,
}

/// B47: the tills the API's own status names (`desktopApps`). None when it names none: no answer, or
/// an API from before B47, which cannot say.
pub fn tills_from(api: &serde_json::Value) -> Option<Vec<Till>> {
    let list = api["desktopApps"].as_array()?;
    Some(
        list.iter()
            .map(|t| Till {
                name: t["name"].as_str().filter(|n| !n.trim().is_empty()).unwrap_or("a till with no name").chars().take(80).collect(),
                version: t["version"].as_str().filter(|v| version::parse(v).is_some()).map(str::to_string),
            })
            .collect(),
    )
}

/// B47: the tills of `tills` that run a desktop app below `need`, by name with what they run. A till
/// whose version is not known counts: nothing says it runs what the release needs.
pub fn tills_below(tills: &[Till], need: &str) -> Vec<String> {
    tills
        .iter()
        .filter(|t| t.version.as_deref().is_none_or(|v| version::is_upgrade(v, need)))
        .map(|t| match &t.version {
            Some(v) => format!("{} (desktop app {v})", t.name),
            None => format!("{} (desktop app not known)", t.name),
        })
        .collect()
}

/// B47: tills by name for a sentence: three at most, and how many more.
pub fn named(tills: &[String]) -> String {
    let shown = tills.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
    match tills.len() {
        n if n > 3 => format!("the tills {shown} and {} more", n - 3),
        1 => format!("the till {shown}"),
        _ => format!("the tills {shown}"),
    }
}

/// B47: the fifth line kept for a version (`state/update-desktop-need.json`), so a later look holds
/// the gate for its offer after the helper removed the bundle it did not switch to.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct KeptLine {
    pub version: String,
    pub need: Option<String>,
}

/// B47: the release whose fifth line the gate reads: the newest version on disk above the one that
/// runs and not on the failed list, as its signed `HOME.json` says it (the helper installs the
/// version before it asks the gate the last time), or else what an earlier look `kept` for the
/// offer's `candidate`. None: no version to install is known, or it says nothing (a home from
/// before B47). B47 mend 3 (F-E): `Err` naming the file when that version's `HOME.json` cannot be
/// read: never the line kept for the offer, nor none, which would open the gate.
pub fn desktop_line(root: &Root, running: &str, failed: &[String], kept: Option<&KeptLine>, candidate: Option<&str>) -> Option<std::result::Result<KeptLine, String>> {
    let on_disk = version::newest_first(root.installed().iter().map(String::as_str))
        .into_iter()
        .find(|v| version::is_upgrade(running, v) && !failed.contains(v));
    if let Some(v) = on_disk {
        return Some(install::ReleaseLines::read(&root.version_dir(&v)).map(|lines| KeptLine { version: v, need: lines.oldest_desktop }).map_err(|e| format!("{e:#}")));
    }
    kept.filter(|k| candidate == Some(k.version.as_str()) && version::is_upgrade(running, &k.version)).cloned().map(Ok)
}

/// B47 (row 21): whether the supervisor wakes the helper now for the update state's mark: an attempt
/// whose version this supervisor runs (a switch being watched), a way back a person asked, or a way
/// back the helper marked and has not made, or a return to the version a person left that is saved
/// and not made (B47 mend, F4: with no attempt, the state names another version than the one that
/// runs, whether that one is on the failed list or not); and not within [`MARK_WAKE_EVERY`] of the
/// last wake (`since_last`).
///
/// B47 mend 3 (F-A): and while a return is not yet judged (`return_pending`), the version returned to
/// running or not, so a helper ended inside its watch is taken up; but never for a return judged
/// failed, after which a person acts and a run of the helper has nothing to do.
///
/// B47 mend 4 (finding 2): except once the version returned to runs again after that verdict (a
/// person restarted it): the run that is woken watches it, and ends the record and its alarm.
///
/// B47 mend 5 (F1): "runs again" is a supervisor started AFTER the verdict, told by its run (`own`:
/// this process and its start) from the one judged ([`install::Returned::started_after_verdict`]).
/// Never the supervisor that was judged, which runs on with its API restarted forever (`backoff.rs`,
/// `Restart=always`): woken for it, a helper would be asked every minute with no end, or end the
/// alarm at a moment its crash loop served.
pub fn mark_wake_due(state: Option<&UpdateState>, running: &str, own: &install::SupervisorRun, since_last: Option<Duration>) -> bool {
    mark_wake_due_at(state, running, own, since_last, install::now_secs())
}

/// [`mark_wake_due`] at `now` (unix seconds).
///
/// B47 mend 6 (F1): while the service's pointing at the state's version has failed (recorded by
/// `helper.rs#ensure_serving`), the version that runs is not woken for every minute because it is not
/// the state's: each run would try the pointing again and fail. It is woken once the pointing's next
/// try is due (`Tries::next_at`: a minute, doubled, 16 minutes at most), and that run points with no
/// stop and restarts only once the service names the state's version: never a flap.
///
/// B47 mend 7 (F2): a restart owed to the state's version after one was found lost
/// (`ServingFault::restarted`) is woken for once its wait has passed, never every minute: the run
/// woken restarts it then, a minute, doubled, 16 minutes apart at most. (F3) The rest of a pointing
/// (the firewall rule) is woken for once its wait has passed, like a pointing.
pub fn mark_wake_due_at(state: Option<&UpdateState>, running: &str, own: &install::SupervisorRun, since_last: Option<Duration>, now: i64) -> bool {
    let Some(s) = state else { return false };
    let person_needed = s.return_live().is_some_and(|r| r.version == s.current && r.person_needed());
    let started_again = s.return_live().is_some_and(|r| r.version == running && r.started_after_verdict(own));
    let pointing = s.serving.as_ref().and_then(|f| f.pointing.as_ref());
    let rest = s.serving.as_ref().and_then(|f| f.rest.as_ref());
    let owed = s.serving.as_ref().and_then(|f| f.restarted.as_ref());
    let marked = s.going_back.is_some()
        || s.attempting.as_ref().is_some_and(|a| a.version == running)
        || s.return_pending().is_some()
        || started_again
        || pointing.is_some_and(|p| now >= p.next_at())
        || rest.is_some_and(|r| now >= r.next_at())
        || (s.attempting.is_none() && !s.current.is_empty() && s.current != running && !person_needed && pointing.is_none() && owed.is_none_or(|o| now >= o.next_at()));
    marked && since_last.is_none_or(|d| d >= MARK_WAKE_EVERY)
}

/// #1414 (F2): `update apply`'s switch, marked and not yet made, woken for a minute apart as a way back's
/// mark is: an attempt of an operator's (`by`), of another version than the one that runs, while the
/// service still names the one that runs (`pointer`, asked only then; None, as when it cannot be read,
/// never wakes). The run woken makes the switch (`reconcile`: the wait, the stop, the pointers, the
/// restart). ⚠ Never once the service names the attempt's version, the switch made: its restart lost,
/// every run woken would take `restart_lost`'s backup. Nor while a pointing fault stands, which
/// [`mark_wake_due_at`] wakes for once its wait has passed.
pub fn apply_wake_due(state: Option<&UpdateState>, running: &str, pointer: &dyn Fn() -> Option<String>, since_last: Option<Duration>) -> bool {
    let Some(s) = state else { return false };
    let unmade = s.attempting.as_ref().is_some_and(|a| a.by == "operator" && a.version != running && a.version == s.current);
    unmade && s.serving.as_ref().is_none_or(|f| f.pointing.is_none()) && since_last.is_none_or(|d| d >= MARK_WAKE_EVERY) && pointer().as_deref() == Some(running)
}

/// FR-20.140 (rows 21 and 52): what a run of the helper that ended early left of a handover or of its way back, woken for a
/// minute apart as the other marks are. Nothing else would: the version the state names runs, or the attempt is of one that
/// does not, and a start of the machine meanwhile starts the version the service still names.
/// - The mark of a handover from the version that runs, not settled.
/// - The way back made, and the service (`pointer`, asked only then; None, as when it cannot be read, never wakes) still
///   names the version gone back from. A pointing that failed is [`mark_wake_due_at`]'s, once its wait has passed.
pub fn handover_wake_due(state: Option<&UpdateState>, running: &str, pointer: &dyn Fn() -> Option<String>, since_last: Option<Duration>) -> bool {
    let Some(s) = state.filter(|_| since_last.is_none_or(|d| d >= MARK_WAKE_EVERY)) else { return false };
    if s.handover_unsettled() {
        return s.attempting.as_ref().is_some_and(|a| a.from == running);
    }
    let made = s.attempting.is_none() && s.current == running && s.serving.as_ref().is_none_or(|f| f.pointing.is_none());
    let left = |v: String| v != running && (s.has_failed(&v) || s.prepared(&v).is_some());
    made && (!s.failed.is_empty() || s.preparing.is_some()) && pointer().is_some_and(left)
}

/// FR-20.140: the version handed over to is watched by this supervisor alone (`supervisor.rs#ApiWatch::watches_alone`), so
/// its mark wakes no run of the helper, which would find just that, each minute for days. ⚠ Not before the service names the
/// version, nor while something of the helper's own is not made right: both are a run's to make.
pub fn left_to_the_supervisor(state: Option<&UpdateState>, running: &str, watches_alone: bool) -> bool {
    watches_alone && state.is_some_and(|s| s.serving.is_none() && s.going_back.is_none() && s.attempting.as_ref().is_some_and(|a| a.version == running) && s.prepared(running).is_some_and(|p| p.switched))
}

/// B47 mend (F6): the wake, spawned at the supervisor's own start (`main.rs`) on a versioned home
/// whose helper a service manager runs, whatever the automatic updates' settings, the HTTPS client
/// or the boot nonce: a way back is made and watched with none of them.
pub fn spawn_wake(root: Option<Root>, serving: Arc<Serving>, data: PathBuf) -> Option<tokio::task::JoinHandle<()>> {
    let root = root.filter(|_| Elsewhere::here().is_none())?;
    // B47 mend 5 (F1): this run of the supervisor, as the helper records the one it judged.
    let own = install::SupervisorRun { pid: std::process::id(), started: Some(install::now_secs()), born: crate::birth::born(std::process::id()) };
    Some(tokio::spawn(wake_while_marked(root, serving, data, own)))
}

/// One look of [`wake_while_marked`]: whether any mark of the update state wakes a run now. `alone`: the supervisor watches the
/// version handed over to alone ([`crate::supervisor::ApiWatch::watches_alone`]). `named`: the version the service names.
fn any_mark_wakes(state: Option<&UpdateState>, owed: Option<&follows::Owed>, running: &str, own: &install::SupervisorRun, alone: bool, named: &dyn Fn() -> Option<String>, since_last: Option<Duration>) -> bool {
    if left_to_the_supervisor(state, running, alone) || follows::mark_left_alone(owed, state, alone) {
        return false;
    }
    mark_wake_due(state, running, own, since_last)
        || apply_wake_due(state, running, named, since_last)
        || handover_wake_due(state, running, named, since_last)
        || (follows::mark_wanted(owed, state) && since_last.is_none_or(|d| d >= MARK_WAKE_EVERY))
}

/// B47: the loop of [`mark_wake_due`], for as long as the supervisor runs.
async fn wake_while_marked(root: Root, serving: Arc<Serving>, data: PathBuf, own: install::SupervisorRun) {
    let mut last: Option<Instant> = None;
    loop {
        let running = serving.version();
        let state = UpdateState::load(&root).ok();
        let since_last = last.map(|t| t.elapsed());
        let alone = crate::supervisor::process_api_watch().lock().unwrap_or_else(|p| p.into_inner()).watches_alone();
        // FR-20.146 (row 72): the supervisor's own way back, marked at once and then left to its gate.
        let owed = follows::owed(state.as_ref(), &serving.home(), &running);
        let named = || crate::pointer::service_version(&root);
        // FR-20.152: the server's page asks for the way back, and says so in the API's status until the helper has taken it.
        if crate::way_back_page::wake_due(crate::way_back_page::ask_of(&serving).await.as_deref(), state.as_ref(), since_last) {
            tracing::info!(version = %running, "the way back or a settle was asked: waking the update helper, which makes it");
            match crate::pointer::wake_helper(&data) {
                Ok(()) => last = Some(Instant::now()),
                Err(e) => tracing::error!(error = %format!("{e:#}"), "the update helper could not be woken for the way back asked on the server's page"),
            }
        } else if any_mark_wakes(state.as_ref(), owed.as_ref(), &running, &own, alone, &named, since_last) {
            tracing::info!(version = %running, "the update state marks a switch or a way back: waking the update helper, which takes its watch up");
            match crate::pointer::wake_helper(&data) {
                Ok(()) => last = Some(Instant::now()),
                Err(e) => tracing::error!(error = %format!("{e:#}"), "the update helper could not be woken"),
            }
        }
        tokio::time::sleep(MARK_LOOK).await;
    }
}

/// The gate as the helper reads it (`update-context`, `update-gate`): `open`, and `reason` when closed.
fn gate_json(gate: &Gate) -> serde_json::Value {
    match gate {
        Gate::Open => serde_json::json!({ "open": true }),
        Gate::Closed { reason, .. } => serde_json::json!({ "open": false, "reason": reason }),
    }
}

/// The windows an available version was kept from by open sessions (`state/update-deferrals.json`), or the restart that follows a
/// handover by anything.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Deferrals {
    pub version: String,
    pub windows: Vec<String>,
    /// FR-20.146: what was in the way in the last of them, said when nobody could see it (by day the gate is shut by the clock).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_the_way: Option<InTheWay>,
    /// #1883: the nights in a row that a backup held. They are over at a look that finds the gate open and no backup at work, once a backup was
    /// seen to end by itself, and once the version was made ([`Updates::forget_the_nights`]).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub by_backup: Vec<String>,
}

/// A [`Cause`], as it is kept.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct InTheWay {
    pub by: String,
    pub why: String,
    /// The night, and [`Cause::weight`].
    pub day: String,
    pub weight: u8,
}

impl InTheWay {
    /// A try was made that night, and failed.
    pub fn was_tried(&self) -> bool {
        self.weight >= FAILED
    }
}

/// A maintenance window that is open: the day it began on, and when (Unix seconds).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Night {
    pub day: time::Date,
    pub began: i64,
}

impl Deferrals {
    fn file(data: &std::path::Path) -> PathBuf {
        data.join("state").join("update-deferrals.json")
    }

    pub fn load(data: &std::path::Path) -> Self {
        std::fs::read_to_string(Self::file(data)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    /// How many nights before `tonight` a backup held.
    fn nights_by_backup(&self, tonight: Option<time::Date>) -> usize {
        let tonight = tonight.map(|d| d.to_string());
        self.by_backup.iter().filter(|d| Some(*d) != tonight.as_ref()).count()
    }

    /// #1883: from what age on (in seconds) a backup is not waited for `tonight`, whatever the window; None: the window's measure alone.
    pub fn past_a_backup(&self, tonight: Option<time::Date>) -> Option<u64> {
        (tonight.is_some() && self.nights_by_backup(tonight) >= NIGHTS_A_BACKUP_HOLDS).then_some(A_BACKUP_MAY_TAKE)
    }

    /// Whether `cause` kept `day`'s window by a backup; with none, the gate was open: the nights in a row are over, but for those that
    /// opened it past a backup at work ([`Self::past_a_backup`]; `none`: none is), which the helper's own looks at the gate still need.
    fn seen_a_backup(&mut self, day: time::Date, cause: Option<&Cause>, none: bool) {
        match cause {
            None if none || self.past_a_backup(Some(day)).is_none() => self.by_backup.clear(),
            Some(Cause { by: By::BackupRuns | By::BackupHangs, .. }) if !self.by_backup.contains(&day.to_string()) => self.by_backup.push(day.to_string()),
            _ => {}
        }
    }

    /// Count `day`'s window against `version`. A new version starts from none: seven deferrals of
    /// last month's release never count against an unrelated one.
    pub fn record(&mut self, version: &str, day: time::Date) -> usize {
        if self.version != version {
            *self = Deferrals { version: version.to_string(), ..Default::default() };
        }
        let d = day.to_string();
        if !self.windows.contains(&d) {
            self.windows.push(d);
        }
        self.windows.len()
    }

    /// What was in the way in `day`'s window, of a window that counts: the last seen that night, unless something heavier was.
    pub fn note(&mut self, version: &str, day: time::Date, cause: &Cause) {
        let day = day.to_string();
        // Of an earlier night: a try called off in it is known until the next one (`called_off`).
        let heavier = self.in_the_way.as_ref().is_some_and(|w| w.day > day || (w.day == day && w.weight > cause.weight));
        if self.version == version && self.windows.contains(&day) && !heavier {
            self.in_the_way = Some(InTheWay { by: cause.by.word().into(), why: cause.why.clone(), day, weight: cause.weight });
        }
    }

    /// FR-20.150: a reason of a day that is still to come was written while the clock was ahead. Nothing is heavier than it, so it
    /// would stay the one said until that day.
    fn forget_what_is_to_come(&mut self, today: Option<time::Date>) {
        self.in_the_way.take_if(|w| today.zip(day_from(&w.day)).is_some_and(|(today, day)| day > today));
    }

    /// `v`'s windows, whether they alarm, and what was in the way in the last of them, for the status of `version`.
    pub fn say(&self, version: &str, v: &mut serde_json::Value) {
        let windows = if self.version == version { self.windows.len() } else { 0 };
        v["blockedWindows"] = windows.into();
        v["alarm"] = (windows >= ALARM_WINDOWS).into();
        if let Some(w) = self.in_the_way.as_ref().filter(|_| windows > 0) {
            v["inTheWay"] = serde_json::json!({ "by": w.by, "why": w.why });
        }
    }
}

/// A day as the update state writes it (`2026-12-07`).
fn day_from(s: &str) -> Option<time::Date> {
    let mut n = s.splitn(3, '-').map(|n| n.parse::<u16>().ok());
    let (y, m, d) = (n.next()??, n.next()??, n.next()??);
    time::Date::from_calendar_date(y.into(), time::Month::try_from(u8::try_from(m).ok()?).ok()?, u8::try_from(d).ok()?).ok()
}

/// FR-20.150: the window in which the last try of a handover to `version` was called off, and what called it off. It went by
/// without the update, whatever its gate said before and after. None for a version switched to by a restart.
fn called_off(version: &str, prepared: Option<&install::Preparing>, last: Option<&LastAttempt>, night: Option<Night>) -> Option<(time::Date, Cause)> {
    let p = prepared.filter(|p| p.version == version && p.handover && !p.switched)?;
    // By what was at work: the state names the window, which may be over by this look. ⚠ Only of the last try: the state keeps
    // `held_at` over one that failed otherwise, and that one's night counts too.
    let held = p.held_at.filter(|_| !p.held.is_empty()).and_then(|_| day_from(&p.held_in));
    let day = held.or_else(|| {
        let night = night?;
        let failed = last.filter(|a| a.version == version && a.at >= night.began)?;
        failed.error.as_deref()?.contains(install::NOT_HANDED_OVER).then_some(night.day)
    })?;
    let by = match p.held_by_a_backup().filter(|_| held.is_some()) {
        None => By::Other,
        Some(since) if since.zip(p.held_at).is_some_and(|(since, at)| at - since >= BACKUP_HANGS as i64) => By::BackupHangs,
        Some(_) => By::BackupRuns,
    };
    Some((day, Cause::failed(by, format!("the switch was called off: {}", p.why))))
}

/// #1883: the last try at `version`, where it was made since `since` (Unix seconds) and the backup folder did not answer. The night is over
/// for it: each further try would download the version again to ask the same folder.
fn over_the_folder<'a>(version: &str, last: Option<&'a LastAttempt>, since: i64) -> Option<&'a str> {
    let a = last.filter(|a| a.version == version && a.at >= since)?;
    a.error.as_deref().filter(|why| why.contains(install::FOLDER_SILENT))
}

/// FR-20.150: whether the last wake went to a backup: a gate was found shut by one since (`seen`), or one held
/// the try of a handover it made. The next wake is then not an hour away: once the gate is open again it is made, one for each such wake.
fn spent_on_a_backup(prepared: Option<&install::Preparing>, seen: bool, woken_at: i64) -> bool {
    seen || prepared.filter(|p| p.handover).is_some_and(|p| p.held_by_a_backup().is_some() && p.held_at.is_some_and(|held| held > woken_at))
}

/// What `lgr-server status` adds to an update that waits, or to its last step, once it alarms: for how many windows, what was in
/// the way in the last of them, and the one thing the owner does. Empty with no alarm.
pub fn alarm_words(update: &serde_json::Value) -> String {
    if update["alarm"] != true {
        return String::new();
    }
    let windows = update["blockedWindows"].as_u64().unwrap_or(0);
    match (update["inTheWay"]["by"].as_str(), update["inTheWay"]["why"].as_str()) {
        (Some(by), Some(why)) => format!("  ALARM: for {windows} windows; in the last: {why}. {}", what_to_do(by, update["lastStep"] == true)),
        _ => format!("  ALARM: for {windows} windows"),
    }
}

/// The version the running home says it is (`HOME.json`), or the binary's.
pub fn running_version(paths: &crate::config::Paths) -> String {
    install::HomeManifest::read(&paths.home).map(|m| m.version).unwrap_or_else(|_| env!("CARGO_PKG_VERSION").to_string())
}

/// An update global offers: its version, and the SUPTO version it waits for, if it does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub version: String,
    pub supto_waiting: Option<String>,
}

/// FR-20.149: an answer of lgrai.app's that names a release and no build of it for `target`.
pub fn no_build(offer: &serde_json::Value, target: &str) -> bool {
    offer["version"].is_string() && offer["targets"].is_object() && offer["targets"][target].is_null()
}

/// FR-20.149: the version of a release that is newer than what runs and carries no build for `target`: nobody installs it
/// here, and "up to date" would not be so. lgrai.app answers a Mac with it (`server-release.service.ts`).
fn without_ours(offer: &serde_json::Value, target: &str, running: &str) -> Option<String> {
    let v = offer["version"].as_str()?;
    (no_build(offer, target) && version::is_upgrade(running, v)).then(|| v.to_string())
}

/// #952: the helper's last attempt, when it failed for `candidate` and the helper has not been woken
/// for it since. `woken_at` (Unix seconds): when this supervisor last woke the helper for this
/// candidate. An attempt that failed before the offer was read names no version: it counts only
/// once this supervisor woke the helper for this candidate before it. A newer offered version, or a
/// later attempt that went well, is no failure.
pub fn failure_for<'a>(candidate: &str, last: Option<&'a LastAttempt>, woken_at: Option<i64>) -> Option<&'a LastAttempt> {
    let a = last.filter(|a| a.error.is_some())?;
    let ours = a.version == candidate || (a.version.is_empty() && woken_at.is_some());
    // Woken again since: a retry runs (or is about to), and it installs until it says otherwise.
    let since_wake = woken_at.is_none_or(|w| a.at >= w);
    (ours && since_wake).then_some(a)
}

/// #952: when the helper is next woken for a candidate whose last attempt failed (Unix seconds), as
/// far as the supervisor can say: in an open window, an hour after the last wake; outside it, when it
/// next opens. A window kept by tills or a network change says why instead, and automatic updates
/// that are off never try.
pub fn next_try(gate: &Gate, settings: Settings, local_minutes: Option<u32>, now: i64, woken_at: Option<i64>) -> Option<i64> {
    match gate {
        Gate::Open => Some(woken_at.map_or(now, |w| now.max(w + WAKE_EVERY.as_secs() as i64))),
        Gate::Closed { .. } if !settings.auto => None,
        Gate::Closed { .. } => {
            let minutes = local_minutes?;
            if in_window(minutes, settings.window) {
                return None;
            }
            Some(next_night(settings, minutes, now))
        }
    }
}

/// When the window next opens (Unix seconds).
fn next_night(settings: Settings, local_minutes: u32, now: i64) -> i64 {
    let until = (settings.window.0 + 24 * 60 - local_minutes) % (24 * 60);
    now - now.rem_euclid(60) + i64::from(until) * 60
}

/// #370, #952: whether the update status holds the night's restart for libraries. Only an update
/// that installs tonight does: its own restart runs the new libraries. A failing one never.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn holds_night_restart(update: &serde_json::Value) -> bool {
    update["state"] == "installing"
}

pub(crate) fn rfc3339(secs: i64) -> Option<String> {
    time::OffsetDateTime::from_unix_timestamp(secs).ok()?.format(&time::format_description::well_known::Rfc3339).ok()
}

/// FR-20 P1-2: what the status says of a version that was refused because its database would not
/// open this server's data (`updateRefused`, beside `database`): the version, when, and the reason.
/// Unlike `failing` it needs no offer: a package's install ends with 0 after such a refusal, the
/// version it carried need not be the one on offer, and a master that is not registered has no
/// update status at all.
///
/// Null unless the helper's last attempt was such a refusal, says why, and names a version newer
/// than `running`, the version that runs. A version the server has moved to since, or past, is no
/// longer refused, and the next attempt of any kind writes over the last.
pub fn refused_of(running: &str, last: Option<&LastAttempt>) -> serde_json::Value {
    let Some(a) = last.filter(|a| a.refused && crate::version::is_upgrade(running, &a.version)) else { return serde_json::Value::Null };
    match (a.error.as_deref().filter(|why| !why.is_empty()), rfc3339(a.at)) {
        (Some(reason), Some(at)) => serde_json::json!({ "version": a.version, "at": at, "reason": reason }),
        _ => serde_json::Value::Null,
    }
}

/// #1062: the version a package installed while this one runs, which runs from the service's next
/// start ([`crate::supervisor::waits_for_restart`] says it of any state: this is the package's case
/// alone). Until that start nothing the helper does is of use: it would find the version waiting
/// (`Verdict::AwaitsRestart`), and an offer newer still installs only once that one was watched. An
/// attempt the helper or an operator marked is not one: with the service not running it, their
/// switch stopped half-way, and the helper's next run finishes it. `reconcile` moves pointers that
/// were not moved, and a restart that was lost is made at an open gate, after a backup
/// (`helper::restart_lost`).
pub fn installed_by_package_waiting(state: Option<&UpdateState>, running: &str) -> Option<String> {
    let a = state?.attempting.as_ref()?;
    (a.by == "package" && a.version != running).then(|| a.version.clone())
}

/// B46: the date the helper is woken to count as a day the version that runs ran on: today, when the
/// version that runs is the confirmed one, its way back is open and today is not counted yet.
pub fn day_to_count(state: Option<&UpdateState>, running: &str, today: Option<time::Date>) -> Option<time::Date> {
    let (s, today) = (state?, today?);
    if s.attempting.is_some() || s.current != running {
        return None;
    }
    match s.way_back(running) {
        install::WayBack::Open { days } if !days.contains(&today.to_string()) => Some(today),
        _ => None,
    }
}

/// B46: the date to wake the helper for now ([`day_to_count`]), at most once an hour for the same
/// date: `last` is the date it was last woken for, and how long ago. A new date wakes it at once.
pub fn day_wake_due(state: Option<&UpdateState>, running: &str, today: Option<time::Date>, last: Option<(time::Date, Duration)>) -> Option<time::Date> {
    let date = day_to_count(state, running, today)?;
    last.is_none_or(|(d, ago)| d != date || ago >= WAKE_EVERY).then_some(date)
}

/// What the loop does with the version on offer, at one look ([`offer_step`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OfferStep<'a> {
    Nothing,
    /// Wake the helper for it.
    Wake(&'a str),
    /// A window a till kept it out of: counted against the tills.
    Count(&'a str),
}

/// What the loop does with `candidate`: `held` (a version a package installed waits for its start, or
/// B46's way back is open) does nothing with any offer, nor counts a window against the tills; a
/// SUPTO version that waits neither; an open gate wakes the helper, at most once an hour for one
/// version (`last_wake`: the version last woken for, and how long ago); a till that keeps the gate
/// closed counts the window.
pub fn offer_step<'a>(candidate: Option<&'a Candidate>, gate: &Gate, held: bool, last_wake: Option<(&str, Duration)>) -> OfferStep<'a> {
    match (candidate, gate) {
        _ if held => OfferStep::Nothing,
        // FR-20.50: not before its declaration, whatever the gate says; nothing is counted.
        (None, _) | (Some(Candidate { supto_waiting: Some(_), .. }), _) => OfferStep::Nothing,
        (Some(Candidate { version: v, .. }), Gate::Open) => {
            if last_wake.is_none_or(|(w, ago)| w != v || ago >= WAKE_EVERY) {
                OfferStep::Wake(v)
            } else {
                OfferStep::Nothing
            }
        }
        (Some(Candidate { version: v, .. }), Gate::Closed { busy: true, .. }) => OfferStep::Count(v),
        (Some(_), Gate::Closed { .. }) => OfferStep::Nothing,
    }
}

/// B46-W3 N3: what one look of the loop ([`Updates::run`]) makes of the update state as it loaded
/// (`loaded`; None where nothing is versioned).
struct Held<'a> {
    /// The state, when it could be read.
    state: Option<UpdateState>,
    /// #1062: a version a package installed, waiting for the service's next start.
    waiting: Option<String>,
    /// B46: the way back the status reports, a missing state's own ([`missing_way_back`]) included.
    way_back: serde_json::Value,
    /// What is done with the offer: nothing while a version waits or the way back is open
    /// ([`offer_step`]).
    step: OfferStep<'a>,
}

/// [`Held`], from what one look of the loop read: the state, the version that runs, today, the
/// offer, the gate, and the version the helper was last woken for and how long ago.
fn held_look<'a>(loaded: Option<Result<UpdateState>>, running: &str, today: Option<time::Date>, candidate: Option<&'a Candidate>, gate: &Gate, last_wake: Option<(&str, Duration)>) -> Held<'a> {
    let missing = matches!(&loaded, Some(Err(e)) if UpdateState::is_missing(e));
    let state = loaded.and_then(Result::ok);
    let waiting = installed_by_package_waiting(state.as_ref(), running);
    // B46-W2 F2: a state missing on a versioned root is held, and the status says so.
    let way_back = if missing { missing_way_back(running) } else { way_back_of(state.as_ref(), running, today) };
    let open = open_reason(&way_back).is_some();
    let step = offer_step(candidate, gate, waiting.is_some() || open, last_wake);
    Held { state, waiting, way_back, step }
}

/// B46-W2 F2: what the status says while the update state is missing on a root with versions on disk
/// (`install::StateMissing`): held, why, and how it ends.
pub fn missing_way_back(running: &str) -> serde_json::Value {
    serde_json::json!({ "version": running, "confirmed": false, "settled": false, "stateMissing": true, "reason": install::STATE_MISSING_REASON })
}

/// B46: the day the way back closes at the earliest, if the version runs every day from `today` on.
pub fn open_until(days: &[String], today: time::Date) -> time::Date {
    let left = install::SETTLE_DAYS.saturating_sub(days.len()).max(1);
    let ahead = if days.contains(&today.to_string()) { left } else { left - 1 };
    today.checked_add(time::Duration::days(ahead as i64)).unwrap_or(today)
}

/// B46: what the status says of the way back from the version that runs (`wayBack`): whether it is
/// confirmed and settled, and while it is open, the days counted and until when. Null where there is
/// no update state (an install nothing versions, or a state that cannot be read).
pub fn way_back_of(state: Option<&UpdateState>, running: &str, today: Option<time::Date>) -> serde_json::Value {
    let Some(s) = state else { return serde_json::Value::Null };
    let mut v = way_back_alone(s, running, today);
    // B47 (FR-20.126): a way back a person asked, while it is watched; the return, said loudly; and
    // how many ways back the state recorded (row 91).
    if let Some(m) = &s.going_back {
        v["goingBack"] = serde_json::json!({ "left": m.left, "to": m.to, "at": rfc3339(m.at), "by": m.by, "reason": m.reason, "ask": m.ask });
    }
    // B47 mend 3 (F-F, row 73): with the return's own verdict: being made, made, or failed too.
    // B47 mend 4 (findings 2, 3): only a record that has not ended, and what runs while it is made.
    if let Some(r) = s.return_live() {
        v["returned"] = serde_json::json!({
            "version": r.version,
            "from": r.from,
            "at": rfc3339(r.at),
            "reason": r.reason,
            "ran": r.verdict.as_ref().map(|v| v.ran),
            "returnReason": r.verdict.as_ref().filter(|v| !v.ran).map(|v| v.reason.clone()),
            "personNeeded": r.person_needed(),
            "restarts": r.restarts,
            "seen": (!r.seen.is_empty() && r.verdict.is_none()).then(|| r.seen.clone()),
            "said": if r.person_needed() { format!("the way back and the return both failed: {}", r.said()) } else { format!("the way back failed: {}", r.said()) },
        });
    }
    if s.ways_back > 0 {
        v["waysBack"] = s.ways_back.into();
    }
    v
}

/// B46: [`way_back_of`], of the version that runs alone.
fn way_back_alone(s: &UpdateState, running: &str, today: Option<time::Date>) -> serde_json::Value {
    let c = s.confirmation.as_ref().filter(|c| c.version == running);
    match s.way_back(running) {
        install::WayBack::NotConfirmed(_) => serde_json::json!({ "version": running, "confirmed": false, "settled": false }),
        install::WayBack::Settled => serde_json::json!({
            "version": running,
            "confirmed": true,
            "settled": true,
            "settledAt": c.and_then(|c| c.settled_at).and_then(rfc3339),
            "settledBy": c.and_then(|c| c.settled_by.clone()),
            // B46-W3: settled from a missing state, with no watch that confirmed it.
            "unproven": c.is_some_and(|c| c.unproven),
        }),
        install::WayBack::Open { days } => serde_json::json!({
            "version": running,
            "confirmed": true,
            "settled": false,
            "to": s.previous,
            "confirmedAt": c.and_then(|c| rfc3339(c.at)),
            "daysCounted": days.len(),
            "daysNeeded": install::SETTLE_DAYS,
            "until": today.map(|t| open_until(&days, t).to_string()),
        }),
    }
}

/// B46: the reason the status gives while the way back is open: short enough for what global keeps
/// of it (160 characters).
fn open_reason(way_back: &serde_json::Value) -> Option<String> {
    if way_back["stateMissing"] == true {
        return Some(install::STATE_MISSING_REASON.to_string());
    }
    if way_back["confirmed"] != true || way_back["settled"] != false {
        return None;
    }
    let to = way_back["to"].as_str().filter(|t| !t.is_empty()).unwrap_or("the version before");
    Some(match way_back["until"].as_str() {
        Some(until) => format!("the way back to {to} stays open until {until}: `lgr-server update settle` ends it sooner"),
        None => format!("the way back to {to} stays open: `lgr-server update settle` ends it sooner"),
    })
}

/// What one look found, for the status.
pub struct Look<'a> {
    pub running: &'a str,
    pub supto: &'a str,
    pub auto: bool,
    /// #1062: [`installed_by_package_waiting`].
    pub waiting: Option<&'a str>,
    pub candidate: Option<&'a Candidate>,
    /// FR-20.149: [`without_ours`].
    pub without_ours: Option<&'a str>,
    pub gate: &'a Gate,
    pub deferrals: &'a Deferrals,
    /// The helper's last attempt, when it failed for this candidate (`failure_for`).
    pub failure: Option<&'a LastAttempt>,
    /// Unix seconds (`next_try`).
    pub next_try: Option<i64>,
    pub checked_at: &'a str,
    /// FR-20.137: the kind of switch the helper chose for the candidate.
    pub prepared: Option<&'a install::Preparing>,
    /// B46: [`way_back_of`].
    pub way_back: &'a serde_json::Value,
}

/// The update status (`update` in the supervisor's status, and the health frame global keeps), with
/// the way back from the version that runs (B46, `wayBack`) whatever else it says.
pub fn status_of(l: &Look) -> serde_json::Value {
    let mut v = update_status(l);
    if !l.way_back.is_null() {
        v["wayBack"] = l.way_back.clone();
    }
    if let Some(p) = l.prepared {
        v["switch"] = serde_json::json!({ "by": if p.handover { "handover" } else { "restart" }, "why": p.why, "tries": p.tries });
    }
    v
}

fn update_status(l: &Look) -> serde_json::Value {
    // #1062: an update that waits, in the words every reader of the status knows (global keeps no
    // state it does not know). Never `installing`: nothing installs before that start, and the night
    // restart would wait for it in vain (`holds_night_restart`).
    if let Some(w) = l.waiting {
        return serde_json::json!({
            "state": "deferred",
            "running": l.running,
            "supto": l.supto,
            "available": w,
            "reason": "installed, it runs from the server's next start",
            "blockedWindows": 0,
            "alarm": false,
            "checkedAt": l.checked_at,
        });
    }
    let open = open_reason(l.way_back);
    let Some(c) = l.candidate else {
        let mut v = serde_json::json!({ "state": "up-to-date", "running": l.running, "supto": l.supto, "auto": l.auto, "checkedAt": l.checked_at });
        if let Some(reason) = open {
            v["reason"] = reason.into();
        } else if let Some(theirs) = l.without_ours {
            // A state global knows, as above. Nothing to do about it here, so nothing is counted.
            v["state"] = "deferred".into();
            v["available"] = theirs.into();
            v["reason"] = "that release has no build for this machine: a later one that has it is installed".into();
        }
        return v;
    };
    let v = &c.version;
    // B46: no newer version while the way back is open, and nothing counted against the tills.
    if let Some(reason) = open {
        return serde_json::json!({
            "state": "deferred",
            "running": l.running,
            "supto": l.supto,
            "available": v,
            "reason": reason,
            "blockedWindows": 0,
            "alarm": false,
            "checkedAt": l.checked_at,
        });
    }
    // FR-20.20: the windows open tills kept it out, counted whatever else is said.
    let counted = |mut said: serde_json::Value| {
        l.deferrals.say(v, &mut said);
        said
    };
    let reason = match l.gate {
        Gate::Open => None,
        Gate::Closed { reason, .. } => Some(reason.as_str()),
    };
    // FR-20.50: not before its declaration, whatever the gate says; nothing is counted.
    if let Some(waiting) = &c.supto_waiting {
        return serde_json::json!({
            "state": "deferred",
            "running": l.running,
            "supto": l.supto,
            "available": v,
            "reason": format!("SUPTO version {waiting} waits for its declaration to НАП"),
            "suptoWaiting": waiting,
            "blockedWindows": 0,
            "alarm": false,
            "checkedAt": l.checked_at,
        });
    }
    // #952: the last attempt failed for it. `reason` is why it is not tried now, when it is not.
    if let Some(f) = l.failure {
        return counted(serde_json::json!({
            "state": "failing",
            "running": l.running,
            "supto": l.supto,
            "available": v,
            "error": f.error,
            "failedAt": rfc3339(f.at),
            "nextTryAt": l.next_try.and_then(rfc3339),
            "reason": reason,
            "checkedAt": l.checked_at,
        }));
    }
    match reason {
        None => serde_json::json!({ "state": "installing", "running": l.running, "supto": l.supto, "available": v, "checkedAt": l.checked_at }),
        Some(reason) => counted(serde_json::json!({
            "state": "deferred",
            "running": l.running,
            "supto": l.supto,
            "available": v,
            "reason": reason,
            "checkedAt": l.checked_at,
        })),
    }
}

/// FR-20.12: why nothing on this machine installs an update, when nothing does.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
enum Elsewhere {
    /// The image this server runs from (`LGR_SERVER_IMAGE`, which the Dockerfile sets): it is
    /// updated by its tag.
    Image(String),
    /// A Linux that systemd does not run: there is no update helper to wake.
    NoSystemd,
}

impl Elsewhere {
    fn here() -> Option<Self> {
        #[cfg(target_os = "linux")]
        if !crate::pointer::has_systemd() {
            return Some(match std::env::var("LGR_SERVER_IMAGE").ok().filter(|i| !i.is_empty()) {
                Some(image) => Elsewhere::Image(image),
                None => Elsewhere::NoSystemd,
            });
        }
        None
    }

    /// The update status then: what runs, what global offers, and how it is taken.
    fn status(&self, running: &str, supto: &str, auto: bool, available: Option<&str>, checked_at: &str) -> serde_json::Value {
        let (state, reason) = match (self, available) {
            (Elsewhere::Image(image), Some(v)) => ("image", Some(format!("pull {image}:{v} and start the container from it"))),
            (Elsewhere::Image(_), None) => ("image", None),
            (Elsewhere::NoSystemd, _) => ("manual", Some("no systemd runs this machine, so nothing here installs updates".to_string())),
        };
        serde_json::json!({ "state": state, "running": running, "supto": supto, "auto": auto, "available": available, "reason": reason, "checkedAt": checked_at })
    }
}

pub struct Updates {
    pub registrar: Arc<Registrar>,
    pub settings: Settings,
    pub egress: (u16, String),
    /// Whose version is the one that runs, and its SUPTO version with it (FR-20.50): read at each look, never kept.
    pub serving: Arc<Serving>,
    pub root: Option<Root>,
    deferrals_file: PathBuf,
    /// B47: [`KeptLine`]'s file.
    desktop_file: PathBuf,
    network: Mutex<(Vec<std::net::IpAddr>, Option<Instant>)>,
    pub status: Arc<Mutex<serde_json::Value>>,
    /// How the helper is woken for the restart that follows (`pointer::wake_helper`; a test's own).
    wake: fn(&std::path::Path) -> Result<()>,
    /// FR-20.150: a backup shut a gate since the last wake.
    backup_seen: AtomicBool,
    backups: Mutex<BackupsSeen>,
    /// When a process began (`birth::born`; a test's own).
    born: fn(u32) -> Option<u64>,
}

/// #1883: what the looks at the API made of its backups.
#[derive(Debug, Default)]
struct BackupsSeen {
    /// The last look: it said that none is at work.
    none: bool,
    /// The API (its process) in which one was at work at the last look.
    at_work_in: Option<Process>,
    /// One ended by itself since this was last asked: it is long, and does not hang.
    ended: bool,
}

impl BackupsSeen {
    /// ⚠ One that is gone with its process did not end, though the next API has that process's id (FR-20.156).
    fn look(&mut self, api: &serde_json::Value, born: fn(u32) -> Option<u64>) {
        let serves = api["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok()).map(|pid| Process { pid, born: born(pid) });
        let secs = api["backupsInWorkSecs"].as_array();
        self.none = secs.is_some_and(Vec::is_empty);
        if self.none {
            self.ended |= self.at_work_in.take().zip(serves).is_some_and(|(before, now)| before.is(&now));
        } else if secs.is_some() {
            self.at_work_in = serves;
        }
    }
}

/// What this supervisor's watch says of the version handed over to: it served its clean minutes, or why it failed.
#[derive(Debug, Clone, Default)]
struct Watched {
    clean: bool,
    failed: Option<String>,
}

impl Updates {
    pub fn new(registrar: Arc<Registrar>, settings: Settings, egress: (u16, String), serving: Arc<Serving>, root: Option<Root>) -> Self {
        let deferrals_file = Deferrals::file(&registrar.data);
        let desktop_file = registrar.data.join("state").join("update-desktop-need.json");
        Self { registrar, settings, egress, serving, root, deferrals_file, desktop_file, network: Mutex::new((crate::certs::lan_addresses(), None)), status: Arc::new(Mutex::new(serde_json::Value::Null)), wake: crate::pointer::wake_helper, backup_seen: Default::default(), backups: Default::default(), born: crate::birth::born }
    }

    /// `gates`, and whether a backup shut one of them kept for the next look, whoever asked: the helper that was woken
    /// may meet one that is over by then ([`spent_on_a_backup`]).
    fn met(&self, gates: Gates) -> Gates {
        let shut = |gate: &Gate| matches!(gate, Gate::Closed { by: By::BackupRuns | By::BackupHangs, .. });
        if shut(&gates.restart) || matches!(&gates.handover, Some(Ok(gate)) if shut(gate)) {
            self.backup_seen.store(true, Ordering::SeqCst);
        }
        gates
    }

    fn network_changed_secs_ago(&self) -> Option<u64> {
        let mut n = self.network.lock().unwrap_or_else(|p| p.into_inner());
        let now = crate::certs::lan_addresses();
        if now != n.0 {
            n.0 = now;
            n.1 = Some(Instant::now());
        }
        n.1.map(|t| t.elapsed().as_secs())
    }

    /// B47: the desktop app the version to install needs ([`desktop_line`]), kept for the offer, and the
    /// tills that run below it by the API's status.
    fn desktop_need(&self, api: &serde_json::Value, candidate: Option<&str>) -> Option<std::result::Result<DesktopNeed, String>> {
        let root = self.root.as_ref()?;
        let failed: Vec<String> = UpdateState::load(root).map(|s| s.failed.into_iter().map(|f| f.version).collect()).unwrap_or_default();
        let kept: Option<KeptLine> = std::fs::read_to_string(&self.desktop_file).ok().and_then(|t| serde_json::from_str(&t).ok());
        let line = match desktop_line(root, &self.serving.version(), &failed, kept.as_ref(), candidate)? {
            Ok(line) => line,
            Err(why) => return Some(Err(why)),
        };
        if kept.as_ref() != Some(&line) {
            if let Some(dir) = self.desktop_file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(&self.desktop_file, serde_json::to_string(&line).unwrap_or_default());
        }
        let need = line.need?;
        let below = tills_from(api).map(|t| tills_below(&t, &need));
        Some(Ok(DesktopNeed { release: line.version, need, below }))
    }

    /// The gates as they are now: the clock, the settings, the network, and the API's tills; B47: and the
    /// desktop app the version to install needs (`candidate`: the offer, when the loop asks). `second_api`:
    /// [`Supervisor::second_api`].
    pub async fn gates_now(&self, api: ApiControl, second_api: SecondApi, candidate: Option<&str>) -> (Gates, Option<Night>) {
        let local = local_now();
        // The API's own account of its tills; none (not started, no answer in 2 s) is a busy till.
        let api: serde_json::Value = match api {
            Some((socket, secret)) => match crate::control::call(&socket, &secret, "GET", "/status", Duration::from_secs(2)).await {
                Ok((200, body)) => serde_json::from_str(&body).unwrap_or_default(),
                _ => serde_json::Value::Null,
            },
            None => serde_json::Value::Null,
        };
        let night = local.and_then(|(d, m)| crate::night_restart::night_of(d, m, self.settings.window)).map(|(day, open)| Night { day, began: install::now_secs() - open as i64 });
        (self.met(Gates::of(&self.facts(&api, local, candidate), second_api)), night)
    }

    /// What the gates ask, by the API's status `api` and the machine's clock.
    fn facts(&self, api: &serde_json::Value, local: Option<(time::Date, u32)>, candidate: Option<&str>) -> GateFacts {
        // #1883: from the file, since the helper asks beside the loop.
        let (deferrals, tonight) = (Deferrals::load(&self.registrar.data), local.and_then(|(d, m)| window_day(d, m, self.settings.window)));
        self.backups_seen().look(api, self.born);
        GateFacts {
            auto: self.settings.auto,
            in_window: local.is_some_and(|(_, m)| in_window(m, self.settings.window)),
            network_changed_secs_ago: self.network_changed_secs_ago(),
            pos_open: api["posOpen"].as_u64(),
            fiscal_in_flight: api["fiscalInFlight"].as_u64(),
            // FR-20.146: the restart that follows brings no version that a till could be below.
            desktop: if self.owed().is_some() { None } else { self.desktop_need(api, candidate) },
            till_turn: till_turn_from(api),
            background_tasks: tasks_running(api, local, self.settings.window),
            backups: backups_running(api, local, self.settings.window, deferrals.past_a_backup(tonight)),
            backups_again: deferrals.nights_by_backup(tonight) > 0,
        }
    }

    /// FR-20.146: the restart that this server owes after a handover.
    fn owed(&self) -> Option<follows::Owed> {
        follows::owed(self.root.as_ref().and_then(|r| UpdateState::load(r).ok()).as_ref(), &self.serving.home(), &self.serving.version())
    }

    /// Counts a window of `day` under `name` where `count` says so, and keeps what was in its way: how many there are now, and
    /// whether this one is new.
    fn count_window(&self, deferrals: &mut Deferrals, name: &str, day: time::Date, count: bool, cause: Option<&Cause>) -> (usize, bool) {
        let before = deferrals.clone();
        if count {
            deferrals.record(name, day);
        }
        if let Some(cause) = cause {
            deferrals.note(name, day, cause);
        }
        if count || cause.is_none() {
            deferrals.seen_a_backup(day, cause, self.backups_seen().none);
        }
        self.keep(deferrals, &before);
        (deferrals.windows.len(), count && (deferrals.version != before.version || deferrals.windows.len() != before.windows.len()))
    }

    fn backups_seen(&self) -> std::sync::MutexGuard<'_, BackupsSeen> {
        self.backups.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// #1883: the nights that a backup held say nothing of the next one, once one ended by itself, or the version they kept back was `made`.
    fn forget_the_nights(&self, deferrals: &mut Deferrals, made: bool) {
        let ended = std::mem::take(&mut self.backups_seen().ended);
        if ended || made {
            let before = deferrals.clone();
            deferrals.by_backup.clear();
            self.keep(deferrals, &before);
        }
    }

    /// Writes `deferrals` where they are not as `before`.
    fn keep(&self, deferrals: &Deferrals, before: &Deferrals) {
        if deferrals != before {
            if let Some(dir) = self.deferrals_file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(&self.deferrals_file, serde_json::to_string(deferrals).unwrap_or_default());
        }
    }

    /// A window that went by without the offered `version`: counted, and said in the log from the seventh on (`each_look`: at each
    /// look that finds it so, else once).
    fn count_an_offers_window(&self, deferrals: &mut Deferrals, version: &str, day: time::Date, cause: Option<&Cause>, each_look: bool) {
        let (blocked, new) = self.count_window(deferrals, version, day, true, cause);
        if let Some(w) = deferrals.in_the_way.as_ref().filter(|_| blocked >= ALARM_WINDOWS && (new || each_look)) {
            tracing::error!(version = %version, windows = blocked, "this update has been kept from installing through {blocked} maintenance windows. In the last: {}. {}", w.why, what_to_do(&w.by, false));
        }
    }

    /// What one look does with the offer: the helper woken for it at its gate, or the window counted against it. Answers what the
    /// status says of the look.
    #[allow(clippy::too_many_arguments)]
    fn look_at_the_offer<'a>(&self, running: &str, today: Option<time::Date>, candidate: Option<&'a Candidate>, prepared: Option<&install::Preparing>, gate: &Gate, night: Option<Night>, deferrals: &mut Deferrals, last_wake: &mut Option<(String, Instant, i64)>) -> Held<'a> {
        deferrals.forget_what_is_to_come(today);
        self.forget_the_nights(deferrals, !version::is_upgrade(running, &deferrals.version));
        let seen = self.backup_seen.load(Ordering::SeqCst);
        let spaced = last_wake.as_ref().filter(|(.., at)| !spent_on_a_backup(prepared, seen, *at)).map(|(w, at, _)| (w.as_str(), at.elapsed()));
        let last = self.root.as_ref().and_then(LastAttempt::load);
        let folder = candidate.zip(night).and_then(|(c, night)| Some((c, night, over_the_folder(&c.version, last.as_ref(), night.began)?)));
        let spaced = folder.map(|(c, ..)| (c.version.as_str(), Duration::ZERO)).or(spaced);
        let held = held_look(self.root.as_ref().map(UpdateState::load), running, today, candidate, gate, spaced);
        match held.step {
            OfferStep::Nothing => {}
            OfferStep::Wake(v) => {
                tracing::info!(version = %v, "an update is available and nothing is in its way: waking the update helper");
                self.backup_seen.store(false, Ordering::SeqCst);
                if let Some(night) = night {
                    self.count_window(deferrals, v, night.day, false, None);
                }
                match (self.wake)(&self.registrar.data) {
                    Ok(()) => *last_wake = Some((v.to_string(), Instant::now(), install::now_secs())),
                    Err(e) => tracing::error!(error = %format!("{e:#}"), "the update helper could not be woken"),
                }
            }
            OfferStep::Count(v) => {
                if let Some(night) = night {
                    self.count_an_offers_window(deferrals, v, night.day, gate.cause().as_ref(), true);
                }
            }
        }
        if let Some((c, night, why)) = folder {
            self.count_an_offers_window(deferrals, &c.version, night.day, Some(&Cause::failed(By::BackupFolder, why)), false);
        }
        let ago = |day: time::Date| today.is_none_or(|today| day <= today);
        if let Some((c, (day, cause))) = candidate.and_then(|c| Some((c, called_off(&c.version, prepared, last.as_ref(), night).filter(|(day, _)| ago(*day))?))) {
            self.count_an_offers_window(deferrals, &c.version, day, Some(&cause), false);
        }
        held
    }

    /// FR-20.146: one look while the restart that follows is owed: the helper woken at the restart's gate, or the window counted
    /// against it, and the status. ⚠ No offer is looked at meanwhile: none installs before this version is confirmed.
    fn look_for_the_restart(&self, owed: &follows::Owed, watched: &Watched, (gates, night): (&Gates, Option<Night>), deferrals: &mut Deferrals, last: &mut Option<(String, Instant)>, checked_at: &str) {
        // ⚠ The restart's, never the handover's, which a till may hold open.
        let gate = &gates.restart;
        let mut cause = gate.cause();
        deferrals.forget_what_is_to_come(night.map(|n| n.day));
        self.forget_the_nights(deferrals, false);
        // FR-20.150: a wake that a backup met is not waited out, as in `look_at_the_offer`.
        let seen = self.backup_seen.load(Ordering::SeqCst);
        let since = last.as_ref().filter(|(v, _)| *v == owed.serves && !seen).map(|(_, at)| at.elapsed());
        let attempt = self.root.as_ref().and_then(LastAttempt::load);
        // #1883: the night is over for it, as in `look_at_the_offer`.
        let since = night.and_then(|n| over_the_folder(&owed.serves, attempt.as_ref(), n.began)).map(|_| Duration::ZERO).or(since);
        let mut step = if watched.clean { follows::step(gate, night.is_some(), since) } else { Default::default() };
        if step.wake {
            tracing::info!(version = %owed.serves, home = %owed.home, "the version handed over to serves under the supervisor of another, and nothing is in the way of its restart: waking the update helper");
            self.backup_seen.store(false, Ordering::SeqCst);
            match (self.wake)(&self.registrar.data) {
                Ok(()) => *last = Some((owed.serves.clone(), Instant::now())),
                Err(e) => {
                    step.count = night.is_some();
                    cause = Some(Cause::failed(By::Other, format!("the update helper could not be woken: {e:#}")));
                    tracing::error!(error = %format!("{e:#}"), "the update helper could not be woken");
                }
            }
        }
        if let Some(night) = night.filter(|_| watched.clean) {
            // A try that failed in this window: it did not bring it, whatever shuts the gate now.
            if let Some(failed) = follows::failed_try(owed, attempt.as_ref(), Some(night.began)) {
                step.count = true;
                cause = Some(failed);
            }
            let cause = cause.or_else(|| step.count.then(|| Cause { by: By::Other, why: "the update helper was woken for it, and it did not come".into(), weight: BUSY }));
            let (windows, new) = self.count_window(deferrals, &follows::counted_as(owed), night.day, step.count, cause.as_ref());
            if let Some(w) = deferrals.in_the_way.as_ref().filter(|_| new && windows >= ALARM_WINDOWS) {
                tracing::error!(version = %owed.serves, windows, "the last step of an update, a restart of the server, has waited through {windows} maintenance windows: no newer version installs before it. In the last: {}. {}", w.why, what_to_do(&w.by, true));
            } else if new {
                tracing::warn!(version = %owed.serves, windows, "the last step of an update, a restart of the server, waits: `lgr-server status` says for what");
            }
        }
        let supto = self.serving.supto();
        let mut said = follows::status_of(&follows::Look { owed, clean: watched.clean, failed: watched.failed.as_deref(), auto: self.settings.auto, gate, deferrals, last: attempt.as_ref(), supto: &supto, checked_at });
        let state = self.root.as_ref().and_then(|r| UpdateState::load(r).ok());
        let way_back = way_back_of(state.as_ref(), &owed.serves, local_now().map(|(d, _)| d));
        if !way_back.is_null() {
            said["wayBack"] = way_back;
        }
        self.set(said);
    }

    /// What the helper asks before it downloads and again before it switches: the gate, where
    /// global is, a node token, and the egress to reach it through.
    pub async fn context(&self, api: ApiControl, second_api: SecondApi) -> crate::ipc::Response {
        let Some(reg) = crate::register::current(&self.registrar.data) else {
            return crate::ipc::Response::error("this server is not registered with lgrai.app");
        };
        let (gates, _) = self.gates_now(api, second_api, None).await;
        let token = match crate::node_key::NodeKey::load_or_create(&self.registrar.data) {
            Ok(key) => crate::register::fetch_token(&reg.server, &reg.node_id, &key, &self.registrar.client).await,
            Err(e) => Err(e),
        };
        let token = match token {
            Ok(t) => t,
            Err(e) => return crate::ipc::Response::error(format!("no node token: {e:#}")),
        };
        let mut answer = serde_json::json!({
            "server": reg.server,
            "token": token,
            "egress": { "port": self.egress.0, "secret": self.egress.1 },
        });
        gates.write(&mut answer);
        crate::ipc::Response::status(answer)
    }

    /// The gates alone (`update-gate`, #1069): what the helper asks right before a switch. No node
    /// token, so no network call: a network that fails after a two-hour backup closes nothing.
    pub async fn gate_answer(&self, api: ApiControl, second_api: SecondApi) -> crate::ipc::Response {
        let mut answer = serde_json::json!({});
        self.gates_now(api, second_api, None).await.0.write(&mut answer);
        crate::ipc::Response::status(answer)
    }

    fn set(&self, v: serde_json::Value) {
        *self.status.lock().unwrap_or_else(|p| p.into_inner()) = v;
    }

    fn failed(&self, v: &str) -> bool {
        self.root.as_ref().and_then(|r| UpdateState::load(r).ok()).is_some_and(|s| s.failed.iter().any(|f| f.version == v))
    }

    /// What global offers this machine, if it is newer than what runs: its version, and the SUPTO
    /// version it waits for, if it does. With it, a newer release that has no build for this machine ([`without_ours`]).
    async fn candidate(&self) -> Result<(Option<Candidate>, Option<String>)> {
        let Some(reg) = crate::register::current(&self.registrar.data) else { return Ok((None, None)) };
        let key = crate::node_key::NodeKey::load_or_create(&self.registrar.data)?;
        let token = crate::register::fetch_token(&reg.server, &reg.node_id, &key, &self.registrar.client).await?;
        let (status, offer) = self.registrar.client.json("GET", &format!("{}/api/node/v1/server-release", reg.server), Some(&token), None).await?;
        if status == 204 {
            return Ok((None, None));
        }
        if status != 200 {
            anyhow::bail!("global answered {status} for the server release");
        }
        let v = offer["version"].as_str().unwrap_or_default().to_string();
        if offer["targets"][install::this_target()].is_null() || !version::is_upgrade(&self.serving.version(), &v) || self.failed(&v) {
            return Ok((None, without_ours(&offer, install::this_target(), &self.serving.version())));
        }
        let supto_waiting = crate::supto::waits(&offer, Some(&self.serving.supto()));
        Ok((Some(Candidate { version: v, supto_waiting }), None))
    }

    /// For as long as the supervisor runs.
    pub async fn run(self: Arc<Self>, sup: Arc<Supervisor>) {
        self.run_from(sup, Elsewhere::here(), None).await
    }

    /// [`Updates::run`], with what installs elsewhere and an offer read before passed in.
    async fn run_from(self: Arc<Self>, sup: Arc<Supervisor>, elsewhere: Option<Elsewhere>, mut candidate: Option<Candidate>) {
        if self.root.is_none() {
            self.set(serde_json::json!({ "state": "not-versioned", "note": "this home was not installed by a package: it updates with its package" }));
            return;
        }
        // B47 (row 21): the helper is woken whenever the update state marks a watch and none runs:
        // by the supervisor's own start (`spawn_wake`, B47 mend F6), not here.
        let mut deferrals = Deferrals::load(&self.registrar.data);
        let mut last_offer: Option<Instant> = None;
        let mut not_ours: Option<String> = None;
        // The version, when (to space the wakes), and when by the wall clock (to compare with the
        // helper's last attempt, #952).
        let mut last_wake: Option<(String, Instant, i64)> = None;
        // The failed attempt last logged: once each, not every five minutes.
        let mut last_failure_said: Option<(String, i64)> = None;
        // B46: the date the helper was last woken to count, and when.
        let mut last_day_wake: Option<(time::Date, Instant)> = None;
        // FR-20.146: the version the helper was last woken for to restart into, and when.
        let mut last_follow: Option<(String, Instant)> = None;
        // A minute after start: the API first, and a crash loop never asks global on every start.
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            if self.settings.auto && last_offer.is_none_or(|t| t.elapsed() >= OFFER_EVERY) {
                match self.candidate().await {
                    Ok(found) => {
                        (candidate, not_ours) = found;
                        last_offer = Some(Instant::now());
                    }
                    Err(e) => tracing::warn!(error = %format!("{e:#}"), "the server release could not be checked"),
                }
            }
            let (running, supto) = (self.serving.version(), self.serving.supto());
            // B52: what was handed over to since the offer was read is no offer any more.
            candidate = candidate.filter(|c| version::is_upgrade(&running, &c.version));
            not_ours = not_ours.filter(|v| version::is_upgrade(&running, v));
            let now = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default();
            // FR-20.12: nothing here installs (an image, updated by its tag): say what is offered, and
            // never wake a helper that is not there, nor count windows it could not have used.
            if let Some(elsewhere) = &elsewhere {
                self.set(elsewhere.status(&running, &supto, self.settings.auto, candidate.as_ref().map(|c| c.version.as_str()), &now));
                tokio::time::sleep(TICK).await;
                continue;
            }
            let (gates, night) = self.gates_now(sup.api_control(), sup.second_api(), candidate.as_ref().map(|c| c.version.as_str())).await;
            if let Some(owed) = self.owed() {
                let watched = {
                    let watch = crate::supervisor::process_api_watch();
                    let w = watch.lock().unwrap_or_else(|p| p.into_inner());
                    Watched { clean: w.watches_alone(), failed: w.why_it_failed().map(str::to_string) }
                };
                self.look_for_the_restart(&owed, &watched, (&gates, night), &mut deferrals, &mut last_follow, &now);
                tokio::time::sleep(TICK).await;
                continue;
            }
            let prepared = self.root.as_ref().and_then(|r| UpdateState::load(r).ok()).zip(candidate.as_ref()).and_then(|(s, c)| s.prepared(&c.version).cloned());
            let gate = wake_gate(&gates, prepared.as_ref());
            // #1062: a version a package installed, waiting for the service's next start. The helper
            // is not woken for it, nor for anything newer, and no window is counted against the tills.
            // B46: the way back from the version that runs. While it is open the helper is woken once
            // for each date not yet counted, and never for a newer version.
            let today = local_now().map(|(d, _)| d);
            let Held { state, waiting, way_back, .. } = self.look_at_the_offer(&running, today, candidate.as_ref(), prepared.as_ref(), &gate, night, &mut deferrals, &mut last_wake);
            if let Some(date) = day_wake_due(state.as_ref(), &running, today, last_day_wake.map(|(d, at)| (d, at.elapsed()))) {
                tracing::info!(version = %running, %date, "a day the confirmed version runs on, not yet counted: waking the update helper");
                match crate::pointer::wake_helper(&self.registrar.data) {
                    Ok(()) => last_day_wake = Some((date, Instant::now())),
                    Err(e) => tracing::error!(error = %format!("{e:#}"), "the update helper could not be woken"),
                }
            }
            // #952: what the helper made of its last attempt, for this candidate.
            let last = self.root.as_ref().and_then(LastAttempt::load);
            let woken_at = |v: &str| last_wake.as_ref().filter(|(w, ..)| w == v).map(|(.., at)| *at);
            let failure = candidate.as_ref().and_then(|c| failure_for(&c.version, last.as_ref(), woken_at(&c.version)));
            if let (Some(c), Some(f)) = (&candidate, failure) {
                if last_failure_said.as_ref() != Some(&(c.version.clone(), f.at)) {
                    tracing::warn!(version = %c.version, error = %f.error.as_deref().unwrap_or_default(), "the update helper's last attempt at this version failed: it is tried again later");
                    last_failure_said = Some((c.version.clone(), f.at));
                }
            }
            let next = match (&candidate, failure) {
                // #1883: not tonight again.
                (Some(c), Some(f)) if night.is_some_and(|n| over_the_folder(&c.version, Some(f), n.began).is_some()) => local_now().map(|(_, m)| next_night(self.settings, m, install::now_secs())),
                (Some(c), Some(_)) => next_try(&gate, self.settings, local_now().map(|(_, m)| m), install::now_secs(), woken_at(&c.version)),
                _ => None,
            };
            self.set(status_of(&Look {
                running: &running,
                supto: &supto,
                auto: self.settings.auto,
                waiting: waiting.as_deref(),
                candidate: candidate.as_ref(),
                without_ours: not_ours.as_deref(),
                gate: &gate,
                deferrals: &deferrals,
                failure,
                next_try: next,
                checked_at: &now,
                prepared: prepared.as_ref(),
                way_back: &way_back,
            }));
            tokio::time::sleep(TICK).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(y: i32, m: u8, d: u8) -> time::Date {
        time::Date::from_calendar_date(y, time::Month::try_from(m).unwrap(), d).unwrap()
    }

    #[test]
    fn the_window_wraps_midnight_and_belongs_to_the_night_it_began() {
        let w = Settings::default().window;
        assert!(in_window(22 * 60, w) && in_window(23 * 60 + 59, w) && in_window(0, w) && in_window(5 * 60 + 59, w));
        assert!(!in_window(6 * 60, w) && !in_window(12 * 60, w) && !in_window(21 * 60 + 59, w));
        assert_eq!(window_day(date(2026, 10, 26), 3 * 60, w), Some(date(2026, 10, 25)), "after midnight is the 25th's night");
        assert_eq!(window_day(date(2026, 10, 25), 23 * 60, w), Some(date(2026, 10, 25)));
        assert_eq!(window_day(date(2026, 10, 25), 12 * 60, w), None);
        // A window that does not wrap.
        assert!(in_window(2 * 60, (60, 300)) && !in_window(300, (60, 300)));
        assert_eq!(window_day(date(2026, 1, 1), 2 * 60, (60, 300)), Some(date(2026, 1, 1)));
    }

    #[test]
    fn settings_read_the_operators_and_refuse_nonsense() {
        let op = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(Settings::from_operator(&op(&[])).unwrap(), Settings::default());
        assert_eq!(Settings::from_operator(&op(&[("UPDATE_WINDOW", "01:30-04:00"), ("UPDATE_AUTO", "off")])).unwrap(), Settings { auto: false, window: (90, 240) });
        for bad in ["22:00", "25:00-06:00", "22:00-22:00", "night"] {
            assert!(Settings::from_operator(&op(&[("UPDATE_WINDOW", bad)])).is_err(), "{bad}");
        }
        assert!(Settings::from_operator(&op(&[("UPDATE_AUTO", "maybe")])).is_err());
    }

    fn facts() -> GateFacts {
        GateFacts { auto: true, in_window: true, network_changed_secs_ago: None, pos_open: Some(0), fiscal_in_flight: Some(0), desktop: None, till_turn: Some(TillTurn { held: false, install_secs_ago: None }), background_tasks: 0, backups: None, backups_again: false }
    }

    #[test]
    fn the_gate_waits_for_a_till_in_its_turn_fifteen_minutes_from_its_install() {
        // B56 (#1287, row 84), on doubles of the API's answer.
        let turn = |held, ago| GateFacts { till_turn: Some(TillTurn { held, install_secs_ago: ago }), ..facts() };
        let busy = |g: Gate| matches!(g, Gate::Closed { busy: true, .. });
        assert!(busy(gate(&turn(true, None))), "held, its install not begun: shut");
        assert!(busy(gate(&turn(true, Some(0)))), "held, installing now: shut");
        assert!(busy(gate(&turn(true, Some(15 * 60 - 1)))), "held, inside the 15 minutes: shut");
        assert_eq!(gate(&turn(true, Some(15 * 60))), Gate::Open, "15 minutes from that install: open");
        assert_eq!(gate(&turn(false, None)), Gate::Open, "no till holds the turn: open");
        assert!(busy(gate(&GateFacts { till_turn: None, ..facts() })), "the API cannot say: shut, as busy");
        // What the API says, read: no `tillTurn` (an API that cannot read it) is cannot say.
        assert_eq!(till_turn_from(&serde_json::json!({ "tillTurn": null })), None);
        assert_eq!(till_turn_from(&serde_json::json!({})), None);
        assert_eq!(
            till_turn_from(&serde_json::json!({ "tillTurn": { "held": true, "installSince": "2026-12-20T10:00:00.000Z", "installSecsAgo": 61 } })),
            Some(TillTurn { held: true, install_secs_ago: Some(61) })
        );
        assert_eq!(till_turn_from(&serde_json::json!({ "tillTurn": { "held": true, "installSince": null, "installSecsAgo": null } })), Some(TillTurn { held: true, install_secs_ago: None }));
    }

    #[test]
    fn the_gate_opens_only_at_night_with_every_till_closed() {
        assert_eq!(gate(&facts()), Gate::Open);
        assert!(matches!(gate(&GateFacts { in_window: false, ..facts() }), Gate::Closed { busy: false, .. }));
        assert!(matches!(gate(&GateFacts { auto: false, ..facts() }), Gate::Closed { busy: false, .. }));
        assert!(matches!(gate(&GateFacts { network_changed_secs_ago: Some(120), ..facts() }), Gate::Closed { busy: false, .. }));
        assert_eq!(gate(&GateFacts { network_changed_secs_ago: Some(3600), ..facts() }), Gate::Open);
        // A till, a receipt, or an API that cannot say: busy, and those count toward the alarm.
        for f in [GateFacts { pos_open: Some(1), ..facts() }, GateFacts { pos_open: None, ..facts() }, GateFacts { fiscal_in_flight: Some(1), ..facts() }, GateFacts { fiscal_in_flight: None, ..facts() }] {
            assert!(matches!(gate(&f), Gate::Closed { busy: true, .. }));
        }
        // As the helper reads it, from `update-context` and `update-gate` alike (#1069).
        assert_eq!(gate_json(&Gate::Open), serde_json::json!({ "open": true }));
        assert_eq!(gate_json(&gate(&GateFacts { pos_open: Some(2), ..facts() })), serde_json::json!({ "open": false, "reason": "2 POS session(s) open" }));
    }

    /// FR-20.137 (row 95): what each gate asks. One gate alone where the supervisor makes no handover, and the answer the
    /// helper reads is then the one it always was.
    #[test]
    fn the_handovers_gate_asks_for_no_closed_till_and_for_memory() {
        let two = |f: &GateFacts| Gates::of(f, Some(Ok(())));
        let shut = |g: &Gate| matches!(g, Gate::Closed { .. });
        let answer = |g: &Gates| {
            let mut v = serde_json::json!({});
            g.write(&mut v);
            v.to_string()
        };
        // One gate: a task and too little memory ask nothing, and the answer has one key.
        let busy = GateFacts { background_tasks: 2, ..facts() };
        assert_eq!(Gates::of(&busy, None), Gates { restart: Gate::Open, handover: None });
        assert_eq!(answer(&Gates::of(&busy, None)), r#"{"gate":{"open":true}}"#);
        assert_eq!(answer(&Gates::of(&GateFacts { pos_open: Some(2), ..facts() }, None)), r#"{"gate":{"open":false,"reason":"2 POS session(s) open"}}"#);

        // Two: a till session and a background task shut the restart's alone.
        for f in [GateFacts { pos_open: Some(1), ..facts() }, GateFacts { pos_open: None, ..facts() }, GateFacts { background_tasks: 1, ..facts() }] {
            let g = two(&f);
            assert!(shut(&g.restart) && g.handover == Some(Ok(Gate::Open)), "{g:?}");
        }
        assert!(matches!(two(&GateFacts { background_tasks: 1, ..facts() }).restart, Gate::Closed { busy: false, .. }), "a task is no till");
        // FR-20.150: a backup shuts both, before memory is asked, and says so of one that hangs. With one gate it shuts nothing.
        let backup = GateFacts { backups: Some(60), ..facts() };
        for (secs, by, why) in [(60, By::BackupRuns, "a backup is running"), (93_700, By::BackupHangs, "a backup has been running for 26 hours: it hangs")] {
            for memory in [Ok(()), Err("too little".to_string())] {
                let g = Gates::of(&GateFacts { backups: Some(secs), background_tasks: 1, ..facts() }, Some(memory));
                assert_eq!((g.restart, g.handover), (Gate::busy(by, why), Some(Ok(Gate::busy(by, why)))));
            }
        }
        assert_eq!(Gates::of(&backup, None), Gates { restart: Gate::Open, handover: None });
        // Every other question shuts both, the memory asked or not.
        let need = DesktopNeed { release: "2.0.0".into(), need: "0.2.0".into(), below: Some(vec!["till 1".into()]) };
        for f in [
            GateFacts { auto: false, ..facts() },
            GateFacts { in_window: false, ..facts() },
            GateFacts { network_changed_secs_ago: Some(60), ..facts() },
            GateFacts { fiscal_in_flight: Some(1), ..facts() },
            GateFacts { fiscal_in_flight: None, ..facts() },
            GateFacts { till_turn: None, ..facts() },
            GateFacts { till_turn: Some(TillTurn { held: true, install_secs_ago: Some(60) }), ..facts() },
            GateFacts { desktop: Some(Ok(need)), ..facts() },
        ] {
            for memory in [Ok(()), Err("too little".to_string())] {
                let g = Gates::of(&f, Some(memory));
                assert_eq!(g.handover, Some(Ok(g.restart.clone())));
                assert!(shut(&g.restart));
            }
        }
        // Memory is asked last, and says so.
        let small = Gates::of(&GateFacts { pos_open: Some(1), ..facts() }, Some(Err("too little".into())));
        assert_eq!(answer(&small), r#"{"gate":{"open":false,"reason":"1 POS session(s) open"},"handover":{"open":false,"reason":"too little","tooLittleMemory":true}}"#);
        assert_eq!(answer(&two(&facts())), r#"{"gate":{"open":true},"handover":{"open":true}}"#);
    }

    /// FR-20.137 (row 95): the helper is woken at the gate of the kind it chose, at either before it chose; and a window
    /// counts only when a till kept shut every gate that could wake it.
    #[test]
    fn the_helper_is_woken_at_the_gate_of_the_kind_it_chose() {
        let kind = |handover| install::Preparing { version: "2.0.0".into(), handover, ..Default::default() };
        let (by_handover, by_restart) = (kind(true), kind(false));
        let c = candidate("2.0.0");
        let step = |f: &GateFacts, memory: SecondApi, prepared: Option<&install::Preparing>| match offer_step(Some(&c), &wake_gate(&Gates::of(f, memory), prepared), false, None) {
            OfferStep::Wake(_) => "wake",
            OfferStep::Count(_) => "count",
            OfferStep::Nothing => "-",
        };
        let backup = GateFacts { backups: Some(60), ..facts() };
        let (till, print, task, day) = (GateFacts { pos_open: Some(1), ..facts() }, GateFacts { pos_open: Some(1), fiscal_in_flight: Some(1), ..facts() }, GateFacts { background_tasks: 1, ..facts() }, GateFacts { in_window: false, pos_open: Some(1), ..facts() });
        let small = || Some(Err("too little".to_string()));
        for (what, facts, memory, none, handover, restart) in [
            ("quiet", &facts(), Some(Ok(())), "wake", "wake", "wake"),
            ("a till open", &till, Some(Ok(())), "wake", "wake", "count"),
            ("a till prints", &print, Some(Ok(())), "count", "count", "count"),
            ("a task runs", &task, Some(Ok(())), "wake", "wake", "-"),
            ("outside the window", &day, Some(Ok(())), "-", "-", "-"),
            // FR-20.150: every kind waits for it.
            ("a backup runs", &backup, Some(Ok(())), "count", "count", "count"),
            ("a backup runs, a till open", &GateFacts { backups: Some(60), ..GateFacts { pos_open: Some(1), ..facts() } }, Some(Ok(())), "count", "count", "count"),
            ("a till open, too little memory", &till, small(), "count", "count", "count"),
            ("quiet, too little memory", &facts(), small(), "wake", "wake", "wake"),
            ("a task runs, too little memory", &task, small(), "-", "-", "-"),
            // A supervisor that makes no handover, as every one of today: its one gate, whatever the state holds.
            ("a till open, one gate", &till, None, "count", "count", "count"),
            ("a task runs, one gate", &task, None, "wake", "wake", "wake"),
        ] {
            let said = [None, Some(&by_handover), Some(&by_restart)].map(|p| step(facts, memory.clone(), p));
            assert_eq!(said, [none, handover, restart], "{what}");
        }
        // The status says the kind only where one was chosen.
        let (d, open) = (Deferrals::default(), Gate::Open);
        let refused = install::Preparing { why: "too little".into(), ..kind(false) };
        assert_eq!(status_of(&Look { prepared: Some(&refused), ..look(Some(&c), &open, &d, None, None) })["switch"], serde_json::json!({ "by": "restart", "why": "too little", "tries": 0 }));
        assert!(status_of(&look(Some(&c), &open, &d, None, None)).get("switch").is_none());
    }

    /// Row 60: the restart's gate leaves out a task that ran through the whole window before, as the night's restart does.
    #[test]
    fn a_task_that_held_a_whole_window_is_not_counted() {
        let api = serde_json::json!({ "backgroundTaskSecs": [60, 100_000] });
        assert_eq!(tasks_running(&api, Some((date(2026, 12, 27), 23 * 60)), Settings::default().window), 1);
        assert_eq!(tasks_running(&serde_json::Value::Null, None, Settings::default().window), 0);
    }

    /// FR-20.146 (row 86): this supervisor says that it knows the restart that follows a handover, so it has two gates.
    #[test]
    fn this_supervisor_says_that_it_knows_the_restart_that_follows() {
        let sup = Supervisor::new(Default::default());
        assert_eq!(sup.status()[RESTART_THAT_FOLLOWS], true);
        assert!(sup.second_api().is_some());
    }

    /// FR-20.146: while the restart that follows is owed, a newer offer is not looked at, the window is counted under a name of
    /// its own, and the status says what waits; with `UPDATE_AUTO=off` too, where nothing makes it. A desktop app that a newer
    /// version needs does not shut its gate.
    #[tokio::test(start_paused = true)]
    async fn a_newer_offer_waits_for_the_restart_that_follows_and_the_status_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        UpdateState {
            current: "2.0.0".into(),
            last_known_good: "1.0.0".into(),
            attempting: Some(install::Attempt { version: "2.0.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() }),
            preparing: Some(install::Preparing { version: "2.0.0".into(), handover: true, switched: true, ..Default::default() }),
            ..Default::default()
        }
        .save(&root)
        .unwrap();
        std::fs::create_dir_all(root.version_dir("3.0.0")).unwrap();
        let client = crate::https::Https::with_roots(rustls::RootCertStore::empty(), Arc::new(crate::egress::Rules::through("127.0.0.1", 9, None))).unwrap();
        let registrar = Arc::new(Registrar { data: dir.path().join("data"), client, wake: tokio::sync::Notify::new() });
        let sup = Arc::new(Supervisor::new(Default::default()));
        sup.set_home("1.0.0".into(), Some(root.clone()));
        sup.serving().double_handed_over(dir.path(), "2.0.0", "9.9.9");
        let u = Arc::new(Updates::new(registrar, Settings { auto: false, ..Settings::default() }, (0, String::new()), sup.serving(), Some(root.clone())));
        assert_eq!(u.owed().map(|o| (o.serves, o.home, o.way_back)), Some(("2.0.0".into(), "1.0.0".into(), false)));
        let task = tokio::spawn(u.clone().run_from(sup.clone(), None, Some(Candidate { version: "3.0.0".into(), supto_waiting: None })));
        tokio::time::sleep(Duration::from_secs(90)).await;
        let said = u.status.lock().unwrap().clone();
        assert_eq!((said["state"].as_str(), said["available"].as_str(), said["lastStep"].as_bool()), (Some("deferred"), Some("2.0.0"), Some(true)), "{said}");
        assert!(said["reason"].as_str().unwrap().contains("UPDATE_AUTO=off"));
        task.abort();
        // The seven windows, each once, and each of them new.
        let owed = u.owed().unwrap();
        let (restart, mut kept, mut last) = (Gate::Closed { reason: "a till is updating in its turn".into(), busy: true, by: By::Other }, Deferrals::default(), None);
        for d in 1..=7 {
            for _ in 0..2 {
                // The handover's gate is open: a till in its turn holds the restart's alone.
                let gates = Gates { restart: restart.clone(), handover: Some(Ok(Gate::Open)) };
                u.look_for_the_restart(&owed, &clean(), (&gates, night(d)), &mut kept, &mut last, "now");
            }
            let said = u.status.lock().unwrap().clone();
            assert_eq!((said["blockedWindows"].as_u64(), said["alarm"].as_bool()), (Some(u64::from(d)), Some(d == 7)), "{said}");
        }
        assert!(last.is_none(), "a till in its turn: no helper is woken");
        assert_eq!(kept.in_the_way.as_ref().map(|w| w.why.as_str()), Some("a till is updating in its turn"), "nor tried to be");
        let kept: Deferrals = serde_json::from_str(&std::fs::read_to_string(&u.deferrals_file).unwrap()).unwrap();
        assert_eq!((kept.version.as_str(), kept.windows.len()), ("2.0.0 restart 1", 7));
        // What a till's desktop app would have to be is asked for a version to install, never for this restart.
        std::fs::write(root.version_dir("3.0.0").join("HOME.json"), r#"{"version":"3.0.0","oldestDesktop":"9.9.9"}"#).unwrap();
        let api = serde_json::json!({ "desktopApps": [{ "name": "Till 1", "version": "0.1.0" }] });
        assert!(u.facts(&api, None, Some("3.0.0")).desktop.is_none());
        UpdateState { current: "2.0.0".into(), last_known_good: "2.0.0".into(), ..Default::default() }.save(&root).unwrap();
        sup.set_home("2.0.0".into(), Some(root.clone()));
        assert!(u.owed().is_none() && u.facts(&api, None, Some("3.0.0")).desktop.is_some());
        sup.serving().forget();
    }

    /// FR-20.146: a server that owes the restart, whose helper is woken by `wake`.
    fn owing(dir: &std::path::Path, wake: fn(&std::path::Path) -> Result<()>) -> (Updates, follows::Owed) {
        let client = crate::https::Https::with_roots(rustls::RootCertStore::empty(), Arc::new(crate::egress::Rules::through("127.0.0.1", 9, None))).unwrap();
        let registrar = Arc::new(Registrar { data: dir.join("data"), client, wake: tokio::sync::Notify::new() });
        let u = Updates::new(registrar, Settings::default(), (0, String::new()), Supervisor::new(Default::default()).serving(), Some(Root(dir.to_path_buf())));
        (Updates { wake, ..u }, follows::Owed { serves: "2.0.0".into(), home: "1.0.0".into(), way_back: false, since: 1 })
    }
    fn both(gate: Gate) -> Gates {
        Gates { restart: gate.clone(), handover: Some(Ok(gate)) }
    }

    /// FR-20.146: nobody is woken before the version served its clean minutes, nor is a window counted; a helper that cannot be
    /// woken counts the window at once and is what was in the way; one woken an hour ago with nothing to show counts too.
    #[tokio::test]
    async fn a_wake_that_fails_counts_the_window_and_none_is_made_before_the_clean_minutes() {
        let dir = tempfile::tempdir().unwrap();
        let (u, owed) = owing(dir.path(), |_| anyhow::bail!("Access is denied"));
        let (mut kept, mut last) = (Deferrals::default(), None);
        u.look_for_the_restart(&owed, &Watched::default(), (&both(Gate::Open), night(1)), &mut kept, &mut last, "now");
        assert_eq!(kept, Deferrals::default(), "young: nothing is asked and nothing is counted");
        u.look_for_the_restart(&owed, &clean(), (&both(Gate::Open), night(1)), &mut kept, &mut last, "now");
        let w = kept.in_the_way.clone().unwrap();
        assert_eq!((kept.windows.len(), last.is_none(), w.by.as_str(), w.was_tried()), (1, true, "other", true));
        assert!(w.why.contains("Access is denied"), "{}", w.why);

        let dir = tempfile::tempdir().unwrap();
        let (u, owed) = owing(dir.path(), |_| Ok(()));
        let (mut kept, mut last) = (Deferrals::default(), None);
        u.look_for_the_restart(&owed, &Watched::default(), (&both(Gate::Open), night(1)), &mut kept, &mut last, "now");
        assert!(last.is_none());
        u.look_for_the_restart(&owed, &clean(), (&both(Gate::Open), night(1)), &mut kept, &mut last, "now");
        assert!(last.is_some() && kept.windows.is_empty());
        // The run it woke failed: the night counts at once, not an hour later.
        LastAttempt::failed("2.0.0", "no backup: the disk is full").save(u.root.as_ref().unwrap()).unwrap();
        u.look_for_the_restart(&owed, &clean(), (&both(Gate::Open), night(1)), &mut kept, &mut last, "now");
        assert_eq!((kept.windows.len(), kept.in_the_way.as_ref().map(|w| w.by.as_str())), (1, Some("backup")));
        std::fs::remove_file(LastAttempt::file(u.root.as_ref().unwrap())).unwrap();
        kept = Deferrals::default();
        // An hour ago. ⚠ On Windows no such time is known within an hour of the machine's start.
        if let Some(ago) = Instant::now().checked_sub(WAKE_EVERY) {
            last = Some(("2.0.0".into(), ago));
            u.look_for_the_restart(&owed, &clean(), (&both(Gate::Open), night(1)), &mut kept, &mut last, "now");
            assert_eq!((kept.windows.len(), kept.in_the_way.map(|w| w.by)), (1, Some("other".into())));
        }
    }

    /// FR-20.146: by day, with the gate shut by the clock, the alarm says what was in the way in the nights: a till left open, or
    /// a backup that failed, with its reason, over a till at another hour of the same night; and the one thing to do.
    #[tokio::test]
    async fn the_alarm_says_by_day_what_was_in_the_way_at_night_and_what_to_do() {
        let day = both(Gate::closed("outside the maintenance window"));
        let tills = both(gate(&GateFacts { pos_open: Some(2), ..facts() }));
        for backup in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (u, owed) = owing(dir.path(), |_| Ok(()));
            let root = u.root.clone().unwrap();
            let (mut kept, mut last) = (Deferrals::default(), None);
            // One of an earlier night: not what kept this one.
            LastAttempt { at: install::now_secs() - 90_000, ..LastAttempt::failed("2.0.0", "no backup: an old one") }.save(&root).unwrap();
            for d in 1..=7 {
                u.look_for_the_restart(&owed, &clean(), (&tills, night(d)), &mut kept, &mut last, "now");
                assert_eq!(kept.in_the_way.as_ref().map(|w| (w.by.as_str(), w.why.as_str())), Some(("tills", "2 POS session(s) open")));
                if backup {
                    LastAttempt::failed("2.0.0", "no backup: the disk is full").save(&root).unwrap();
                    u.look_for_the_restart(&owed, &clean(), (&both(Gate::Open), night(d)), &mut kept, &mut last, "now");
                    u.look_for_the_restart(&owed, &clean(), (&tills, night(d)), &mut kept, &mut last, "now");
                    LastAttempt { at: install::now_secs() - 90_000, ..LastAttempt::failed("2.0.0", "no backup: the disk is full") }.save(&root).unwrap();
                }
                u.look_for_the_restart(&owed, &clean(), (&day, None), &mut kept, &mut last, "now");
                let said = u.status.lock().unwrap().clone();
                let tried = if backup && d < 7 { "; the last try: no backup: the disk is full" } else { "" };
                assert_eq!(said["reason"], format!("outside the maintenance window{tried}"), "night {d}");
            }
            let said = u.status.lock().unwrap().clone();
            let (by, why, act) = if backup { ("backup", "no backup: the disk is full", "Put right what the backup says") } else { ("tills", "2 POS session(s) open", "Close the tills at night") };
            assert_eq!(said["inTheWay"], serde_json::json!({ "by": by, "why": why }));
            let line = follows::status_line(&said).unwrap();
            assert!(line.contains(&format!("ALARM: for 7 windows; in the last: {why}. {act}")), "{line}");
            // Kept over a start of the supervisor.
            let read: Deferrals = serde_json::from_str(&std::fs::read_to_string(&u.deferrals_file).unwrap()).unwrap();
            assert_eq!(read, kept);
        }
    }

    /// FR-20.146: the same of an update that waits: one rule, by what an owner does about it.
    #[test]
    fn an_update_that_waits_says_what_was_in_the_way_too() {
        let c = candidate("0.1.913");
        let day = Gate::closed("outside the maintenance window");
        let old_till = DesktopNeed { release: "0.1.913".into(), need: "0.2.0".into(), below: Some(vec!["Till 2 (desktop app 0.1.9)".into()]) };
        for (f, by) in [
            (GateFacts { pos_open: Some(1), ..facts() }, "tills"),
            (GateFacts { desktop: Some(Ok(old_till)), ..facts() }, "desktop"),
            (GateFacts { pos_open: None, ..facts() }, "other"),
            (GateFacts { fiscal_in_flight: Some(1), ..facts() }, "other"),
            (GateFacts { backups: Some(60), ..facts() }, "backupRuns"),
            (GateFacts { backups: Some(90_000), ..facts() }, "backupHangs"),
        ] {
            let by_handover = install::Preparing { handover: true, ..Default::default() };
            let (mut d, cause) = (Deferrals::default(), wake_gate(&Gates::of(&f, Some(Ok(()))), Some(&by_handover)).cause().or_else(|| gate(&f).cause()).unwrap());
            for n in 1..=7 {
                d.record("0.1.913", date(2026, 12, n));
                d.note("0.1.913", date(2026, 12, n), &cause);
            }
            let said = status_of(&look(Some(&c), &day, &d, None, None));
            assert_eq!((said["inTheWay"]["by"].as_str(), said["inTheWay"]["why"].as_str()), (Some(by), Some(cause.why.as_str())));
            assert_eq!(alarm_words(&said), format!("  ALARM: for 7 windows; in the last: {}. {}", cause.why, what_to_do(by, false)));
            // Another version's windows are none of this one's, nor is what was in their way.
            let newer = candidate("0.1.914");
            let other = status_of(&look(Some(&newer), &day, &d, None, None));
            assert_eq!((other["blockedWindows"].as_u64(), other.get("inTheWay")), (Some(0), None));
        }
        assert_eq!(gate(&GateFacts { auto: false, ..facts() }).cause().map(|c| c.by), Some(By::Off));
        // A file from before it, and no alarm.
        let old: Deferrals = serde_json::from_str(r#"{"version":"0.1.913","windows":["1","2","3","4","5","6","7"]}"#).unwrap();
        assert_eq!(alarm_words(&status_of(&look(Some(&c), &day, &old, None, None))), "  ALARM: for 7 windows");
        assert_eq!(alarm_words(&status_of(&look(Some(&c), &day, &Deferrals::default(), None, None))), "");
    }

    /// FR-20.146: a till left open all night stays what kept it, though the API gave no answer at one look after it; a night in
    /// which the API never answered says that.
    #[test]
    fn a_look_the_api_did_not_answer_hides_no_till_left_open() {
        let till = || GateFacts { pos_open: Some(1), ..facts() };
        let newer = |below| Some(Ok(DesktopNeed { release: "2".into(), need: "0.2.0".into(), below }));
        let silent = [
            GateFacts { pos_open: None, ..facts() },
            GateFacts { fiscal_in_flight: None, ..facts() },
            GateFacts { till_turn: None, ..facts() },
            GateFacts { desktop: newer(None), ..facts() },
        ];
        let night = date(2026, 12, 7);
        let kept = |looks: &[&GateFacts]| {
            let mut d = Deferrals::default();
            d.record("2", night);
            for f in looks {
                d.note("2", night, &gate(f).cause().unwrap());
            }
            d.in_the_way.map(|w| (w.by, w.why)).unwrap()
        };
        for f in &silent {
            let (by, why) = kept(&[f]);
            assert!(by == "other" && why.contains("the API cannot say"), "{by} {why}");
            for looks in [vec![&till(), f], vec![f, &till(), f]] {
                assert_eq!(kept(&looks), ("tills".to_string(), "1 POS session(s) open".to_string()), "{why}");
            }
            assert!(kept(&[&GateFacts { network_changed_secs_ago: Some(60), ..facts() }, f]).1.contains("cannot say"));
        }
        // What is known after it is taken: the till was closed since.
        assert_eq!(kept(&[&till(), &GateFacts { fiscal_in_flight: Some(1), ..facts() }]).1, "a fiscal command is in flight");
        assert_eq!(kept(&[&till(), &GateFacts { desktop: newer(Some(vec!["Till 2".into()])), ..facts() }]).0, "desktop");
    }

    /// FR-20.146: a restart of the server is the last step of an update, and installs none that waits: said so.
    #[test]
    fn what_to_do_about_an_update_that_waits_is_no_restart_that_installs_it() {
        let words = |last_step: bool| alarm_words(&serde_json::json!({ "alarm": true, "blockedWindows": 7, "lastStep": last_step, "inTheWay": { "by": "other", "why": "x" } }));
        assert_eq!(words(true), "  ALARM: for 7 windows; in the last: x. Restart the server at a quiet moment");
        assert_eq!(words(false), "  ALARM: for 7 windows; in the last: x. Restart the server at a quiet moment: the update then installs by itself at night, once nothing is in its way");
    }

    /// FR-20.146 (row 72): the supervisor's own way back wakes a run to be marked, and none once it is marked and watched alone.
    #[test]
    fn the_own_way_back_wakes_a_run_for_its_mark_and_none_after_it() {
        let own = install::SupervisorRun { pid: 1, started: Some(1), born: None };
        let state = UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() };
        let wakes = |s: &UpdateState, alone: bool, since: Option<Duration>| any_mark_wakes(Some(s), follows::owed(Some(s), "2.0.0", "1.0.0").as_ref(), "1.0.0", &own, alone, &|| Some("1.0.0".into()), since);
        assert!(wakes(&state, true, None) && wakes(&state, true, Some(MARK_WAKE_EVERY)));
        assert!(!wakes(&state, true, Some(MARK_WAKE_EVERY / 2)));
        let marked = state.going_back_marked(install::GoingBack { left: "2.0.0".into(), to: "1.0.0".into(), by: follows::OWN.into(), ..Default::default() });
        assert!(!wakes(&marked, true, None), "it waits for its gate");
        assert!(wakes(&marked, false, None), "it failed, or is young: a run judges it");
    }

    fn clean() -> Watched {
        Watched { clean: true, failed: None }
    }
    /// The night of a day of December 2026, begun an hour ago.
    fn night(d: u8) -> Option<Night> {
        Some(Night { day: date(2026, 12, d), began: install::now_secs() - 3_600 })
    }

    #[test]
    fn deferrals_count_windows_per_version() {
        let mut d = Deferrals::default();
        assert_eq!(d.record("0.2.0", date(2026, 10, 25)), 1);
        assert_eq!(d.record("0.2.0", date(2026, 10, 25)), 1, "the same night counts once");
        for (i, day) in (26..=31).enumerate() {
            assert_eq!(d.record("0.2.0", date(2026, 10, day)), i + 2);
        }
        assert_eq!(d.windows.len(), ALARM_WINDOWS);
        // Another version starts from none.
        assert_eq!(d.record("0.2.1", date(2026, 11, 1)), 1);
        assert_eq!(d.in_the_way, None);
        // Within a night the heavier stays, whatever is seen after it; the next night's own is taken; one not counted has none.
        let cause = |weight: u8| Cause { by: By::Other, why: weight.to_string(), weight };
        let noted = |d: &mut Deferrals, day: u8, weight: u8| {
            d.note("0.2.1", date(2026, 11, day), &cause(weight));
            d.in_the_way.as_ref().map(|w| w.weight)
        };
        assert_eq!([1, 0, 2, 1].map(|w| noted(&mut d, 1, w)), [Some(1), Some(1), Some(2), Some(2)]);
        assert_eq!(noted(&mut d, 2, 0), Some(2), "not counted");
        d.record("0.2.1", date(2026, 11, 2));
        assert_eq!(noted(&mut d, 2, 0), Some(0));
    }

    #[test]
    fn the_local_clock_reads() {
        let (_, minutes) = local_now().unwrap();
        assert!(minutes < 24 * 60);
    }

    fn candidate(v: &str) -> Candidate {
        Candidate { version: v.into(), supto_waiting: None }
    }

    fn look<'a>(c: Option<&'a Candidate>, gate: &'a Gate, deferrals: &'a Deferrals, failure: Option<&'a LastAttempt>, next_try: Option<i64>) -> Look<'a> {
        Look { running: "0.1.912", supto: "1", auto: true, waiting: None, candidate: c, without_ours: None, gate, deferrals, failure, next_try, checked_at: "t", prepared: None, way_back: &serde_json::Value::Null }
    }

    /// #1062: a version a package installed and the service does not run yet waits, with or without
    /// an offer, and whatever the gate says. It never reads as installing, so the night restart is
    /// not held for it, and global keeps it (a state it knows).
    #[test]
    fn a_version_a_package_installed_waits_for_the_next_start() {
        use crate::install::Attempt;
        let marked = |by: &str, v: &str| UpdateState { current: v.into(), last_known_good: "0.1.912".into(), attempting: Some(Attempt { version: v.into(), from: "0.1.912".into(), at: 1, by: by.into() }), ..Default::default() };
        assert_eq!(installed_by_package_waiting(Some(&marked("package", "0.1.913")), "0.1.912").as_deref(), Some("0.1.913"));
        // Started since: it runs, and the helper watches it.
        assert_eq!(installed_by_package_waiting(Some(&marked("package", "0.1.913")), "0.1.913"), None);
        // A switch of the helper's or an operator's that stopped half-way: the helper's next run
        // finishes it, so it is still woken for.
        assert_eq!(installed_by_package_waiting(Some(&marked("helper", "0.1.913")), "0.1.912"), None);
        assert_eq!(installed_by_package_waiting(Some(&marked("operator", "0.1.913")), "0.1.912"), None);
        // Nothing marked, or no state.
        assert_eq!(installed_by_package_waiting(Some(&UpdateState { current: "0.1.912".into(), last_known_good: "0.1.912".into(), ..Default::default() }), "0.1.912"), None);
        assert_eq!(installed_by_package_waiting(None, "0.1.912"), None);

        let (offer, newer, d) = (candidate("0.1.913"), candidate("0.1.914"), Deferrals::default());
        let busy = Gate::Closed { reason: "1 POS session(s) open".into(), busy: true, by: By::Tills };
        for (c, gate) in [(None, &Gate::Open), (Some(&offer), &Gate::Open), (Some(&newer), &Gate::Open), (Some(&offer), &busy)] {
            let s = status_of(&Look { waiting: Some("0.1.913"), ..look(c, gate, &d, None, None) });
            assert_eq!((s["state"].as_str(), s["available"].as_str(), s["running"].as_str()), (Some("deferred"), Some("0.1.913"), Some("0.1.912")), "{s}");
            assert_eq!((s["reason"].as_str(), s["blockedWindows"].as_u64(), s["alarm"].as_bool()), (Some("installed, it runs from the server's next start"), Some(0), Some(false)));
            assert!(!holds_night_restart(&s), "nothing installs before that start: the night restart is not held for it");
        }
    }

    /// FR-20.149: a newer release with no build for this machine is said, in a state global keeps, and is no "up to date".
    #[test]
    fn a_release_with_no_build_for_this_machine_is_said_and_nothing_waits_for_it() {
        let win = serde_json::json!({ "version": "0.1.913", "targets": { "windows-x64": {} } });
        assert_eq!(without_ours(&win, "macos-arm64", "0.1.912").as_deref(), Some("0.1.913"));
        // As lgrai.app answers a Mac.
        assert_eq!(without_ours(&serde_json::json!({ "version": "0.1.913", "targets": {} }), "macos-arm64", "0.1.912").as_deref(), Some("0.1.913"));
        assert_eq!(without_ours(&win, "windows-x64", "0.1.912"), None, "its own is there");
        assert_eq!(without_ours(&win, "macos-arm64", "0.1.913"), None, "it runs");
        assert_eq!(without_ours(&win, "macos-arm64", "0.1.914"), None, "older");
        assert_eq!(without_ours(&serde_json::Value::Null, "macos-arm64", "0.1.912"), None);

        let (d, c) = (Deferrals::default(), candidate("0.1.914"));
        let s = status_of(&Look { without_ours: Some("0.1.913"), ..look(None, &Gate::Open, &d, None, None) });
        assert_eq!((s["state"].as_str(), s["available"].as_str()), (Some("deferred"), Some("0.1.913")), "{s}");
        assert!(s["reason"].as_str().unwrap().contains("no build for this machine"), "{s}");
        assert!(!holds_night_restart(&s) && s["alarm"] != true && s["blockedWindows"].is_null());
        assert_eq!(status_of(&look(None, &Gate::Open, &d, None, None))["state"], "up-to-date");
        // One it can install is what the status is about.
        assert_eq!(status_of(&Look { without_ours: Some("0.1.913"), ..look(Some(&c), &Gate::Open, &d, None, None) })["available"], "0.1.914");
    }

    /// FR-20.149: the same from lgrai.app's answer to the status, through the look itself.
    #[tokio::test]
    async fn a_look_that_finds_no_build_for_this_machine_says_so_on_the_status() {
        let crate::https::testkit::Server { url, client } = crate::https::testkit::global(|_, path| match path {
            "/api/node/v1/token" => (200, br#"{"accessToken":"t"}"#.to_vec()),
            "/api/node/v1/server-release" => (200, br#"{"version":"1.1.0","targets":{"another-machine":{}}}"#.to_vec()),
            _ => (404, vec![]),
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let (root, data) = (Root(dir.path().to_path_buf()), dir.path().join("data"));
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        std::fs::create_dir_all(data.join("state")).unwrap();
        let reg = crate::register::Registration { server: url, node_id: "n".into(), link_level: "full".into(), orgs: vec![], registered_at: 1 };
        std::fs::write(crate::register::registration_file(&data), serde_json::to_string(&reg).unwrap()).unwrap();
        let registrar = Arc::new(Registrar { data, client, wake: tokio::sync::Notify::new() });
        let sup = Arc::new(Supervisor::new(Default::default()));
        sup.set_home("1.0.0".into(), Some(root.clone()));
        let u = Arc::new(Updates::new(registrar, Settings { auto: true, ..Settings::default() }, (0, String::new()), sup.serving(), Some(root)));
        // The minute before the first look, and then real time: a paused clock ends each call by its deadline.
        tokio::time::pause();
        let task = tokio::spawn(u.clone().run_from(sup.clone(), None, None));
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(61)).await;
        tokio::time::resume();
        let mut said = serde_json::Value::Null;
        for _ in 0..300 {
            said = u.status.lock().unwrap().clone();
            if !said.is_null() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        task.abort();
        assert_eq!((said["state"].as_str(), said["available"].as_str()), (Some("deferred"), Some("1.1.0")), "{said}");
        assert!(said["reason"].as_str().unwrap().contains("no build for this machine"), "{said}");
    }

    /// #952: `failing` only for the candidate, only while nothing was tried since, and never once an
    /// attempt went well or a newer version is offered.
    #[test]
    fn a_failed_attempt_is_failing_only_for_its_candidate_until_something_is_tried_again() {
        let failed = LastAttempt { version: "0.1.913".into(), at: 1_000, error: Some("global answered 401 Unauthorized".into()), refused: false };
        // No attempt yet: nothing fails.
        assert_eq!(failure_for("0.1.913", None, None), None);
        // Failed for this candidate, before any wake of this supervisor, or after its last one.
        assert_eq!(failure_for("0.1.913", Some(&failed), None), Some(&failed));
        assert_eq!(failure_for("0.1.913", Some(&failed), Some(900)), Some(&failed));
        assert_eq!(failure_for("0.1.913", Some(&failed), Some(1_000)), Some(&failed), "the same second is after the wake");
        // Woken again since: a retry is running, and that installs.
        assert_eq!(failure_for("0.1.913", Some(&failed), Some(1_001)), None);
        // A newer version offered: its own attempt, not the old one's error.
        assert_eq!(failure_for("0.1.914", Some(&failed), None), None);
        // A later attempt that went well.
        assert_eq!(failure_for("0.1.913", Some(&LastAttempt { error: None, ..failed.clone() }), None), None);
        // Before the offer was read (no version): only once this supervisor woke the helper for it.
        let unnamed = LastAttempt { version: String::new(), ..failed.clone() };
        assert_eq!(failure_for("0.1.913", Some(&unnamed), None), None);
        assert_eq!(failure_for("0.1.913", Some(&unnamed), Some(900)), Some(&unnamed));
    }

    /// FR-20 P1-2: the status says a refusal with no offer at all (`updateRefused`): only when the
    /// last attempt was a refusal, says why, and names a version newer than the one that runs.
    #[test]
    fn a_refusal_is_said_without_an_offer_and_only_for_a_version_newer_than_the_one_that_runs() {
        let why = "its database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0, and this server's data is compatible with 7.0";
        let refused = LastAttempt { version: "0.2.0".into(), at: 1_764_100_000, error: Some(why.into()), refused: true };
        // The whole of what the status carries: the version, when (RFC 3339), and the reason.
        assert_eq!(refused_of("0.1.912", Some(&refused)), serde_json::json!({ "version": "0.2.0", "at": "2025-11-25T19:46:40Z", "reason": why }));
        // What the helper writes for a refusal is one, as it comes back from disk.
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        LastAttempt::refused("0.2.0", why).save(&root).unwrap();
        let s = refused_of("0.1.912", LastAttempt::load(&root).as_ref());
        assert_eq!((s["version"].as_str(), s["reason"].as_str()), (Some("0.2.0"), Some(why)));
        assert!(s["at"].as_str().is_some_and(|at| at.starts_with("20") && at.ends_with('Z')), "{s}");
        // No attempt, one that went well, and one that failed without being a refusal: nothing.
        assert!(refused_of("0.1.912", None).is_null());
        assert!(refused_of("0.1.912", Some(&LastAttempt::ok("0.2.0"))).is_null());
        assert!(refused_of("0.1.912", Some(&LastAttempt::failed("0.2.0", "the bundle's sha256 is not the offer's"))).is_null());
        // The server runs that version by now, or a newer one: no longer refused.
        assert!(refused_of("0.2.0", Some(&refused)).is_null());
        assert!(refused_of("0.3.1", Some(&refused)).is_null());
        // A refusal with no reason, an empty one, a version or a time that is not one: nothing is made up.
        for not_said in [
            LastAttempt { error: None, ..refused.clone() },
            LastAttempt { error: Some(String::new()), ..refused.clone() },
            LastAttempt { version: String::new(), ..refused.clone() },
            LastAttempt { version: "newest".into(), ..refused.clone() },
            LastAttempt { at: i64::MAX, ..refused.clone() },
        ] {
            assert!(refused_of("0.1.912", Some(&not_said)).is_null(), "{not_said:?}");
        }
        assert!(refused_of("", Some(&refused)).is_null(), "against a running version that does not read, nothing is said");
        // It is still `failing` for an offer of that very version, where the page says it once.
        assert_eq!(failure_for("0.2.0", Some(&refused), None), Some(&refused));
    }

    #[test]
    fn the_state_says_installing_failing_or_deferred() {
        let (c, d) = (candidate("0.1.913"), Deferrals::default());
        let failed = LastAttempt { version: "0.1.913".into(), at: 1_764_100_000, error: Some("the bundle's sha256 is not the offer's".into()), refused: false };
        // No candidate.
        assert_eq!(status_of(&look(None, &Gate::Open, &d, None, None))["state"], "up-to-date");
        // No attempt has failed: installing in an open window.
        let s = status_of(&look(Some(&c), &Gate::Open, &d, None, None));
        assert_eq!((s["state"].as_str(), s["available"].as_str()), (Some("installing"), Some("0.1.913")));
        assert!(!holds_night_restart(&serde_json::json!({ "state": "failing" })));
        assert!(holds_night_restart(&s), "a real install holds the night restart");
        // Failed for it: failing, with the error, when, and the next try.
        let s = status_of(&look(Some(&c), &Gate::Open, &d, Some(&failed), Some(1_764_103_600)));
        assert_eq!(s["state"], "failing");
        assert_eq!(s["error"], "the bundle's sha256 is not the offer's");
        assert_eq!(s["failedAt"], "2025-11-25T19:46:40Z");
        assert_eq!(s["nextTryAt"], "2025-11-25T20:46:40Z");
        assert!(s["reason"].is_null(), "{s}");
        assert!(!holds_night_restart(&s), "a failing update never holds the night restart");
        // Outside the window it still says it is failing, and why it waits; the tills' count stays.
        let closed = Gate::Closed { reason: "outside the maintenance window".into(), busy: false, by: By::Other };
        let seven = Deferrals { version: "0.1.913".into(), windows: (1..=7).map(|d| format!("2026-11-{d:02}")).collect(), ..Default::default() };
        let s = status_of(&look(Some(&c), &closed, &seven, Some(&failed), None));
        assert_eq!((s["state"].as_str(), s["reason"].as_str()), (Some("failing"), Some("outside the maintenance window")));
        assert_eq!((s["blockedWindows"].as_u64(), s["alarm"].as_bool()), (Some(7), Some(true)));
        assert!(s["nextTryAt"].is_null());
        // Without a failure a closed gate is deferred, as before.
        let s = status_of(&look(Some(&c), &closed, &d, None, None));
        assert_eq!((s["state"].as_str(), s["blockedWindows"].as_u64(), s["alarm"].as_bool()), (Some("deferred"), Some(0), Some(false)));
        // A SUPTO version waiting for its declaration says that first.
        let waiting = Candidate { version: "0.1.913".into(), supto_waiting: Some("2".into()) };
        let s = status_of(&look(Some(&waiting), &Gate::Open, &d, Some(&failed), None));
        assert_eq!((s["state"].as_str(), s["suptoWaiting"].as_str()), (Some("deferred"), Some("2")));
    }

    /// B46: 0.1.913 confirmed over 0.1.912, with `days` of December 2026 counted.
    fn confirmed_with(days: &[u8]) -> UpdateState {
        let good = UpdateState { current: "0.1.912".into(), last_known_good: "0.1.912".into(), ..Default::default() };
        let applied = install::apply(&good, "0.1.913", &install::Plan::Attempt { from: "0.1.912".into() }, "helper");
        let mut s = install::confirmed(&applied, applied.attempting.as_ref().unwrap());
        for d in days {
            s.count_day("0.1.913", date(2026, 12, *d), 10);
        }
        s
    }

    /// B46-W2 F5: the loop's wake for a day: at once for a date not woken for, again for the same date
    /// only after an hour (a helper run that did not count it), never for a date counted.
    #[test]
    fn the_loop_wakes_the_helper_for_a_day_at_most_hourly() {
        let s = confirmed_with(&[1, 2]);
        let today = Some(date(2026, 12, 3));
        assert_eq!(day_wake_due(Some(&s), "0.1.913", today, None), Some(date(2026, 12, 3)));
        // Woken for it a minute ago: not again; an hour ago: again.
        assert_eq!(day_wake_due(Some(&s), "0.1.913", today, Some((date(2026, 12, 3), Duration::from_secs(60)))), None);
        assert_eq!(day_wake_due(Some(&s), "0.1.913", today, Some((date(2026, 12, 3), WAKE_EVERY))), Some(date(2026, 12, 3)));
        // Woken a minute ago for yesterday: today wakes it at once.
        assert_eq!(day_wake_due(Some(&s), "0.1.913", today, Some((date(2026, 12, 2), Duration::from_secs(60)))), Some(date(2026, 12, 3)));
        // A date counted: never.
        assert_eq!(day_wake_due(Some(&s), "0.1.913", Some(date(2026, 12, 2)), None), None);
    }

    /// B46-W2 F5: while the way back is open (or a package's version waits) a newer offer is skipped:
    /// the helper is not woken for it, at an open gate, and no window is counted against the tills.
    #[test]
    fn a_newer_offer_is_skipped_while_the_way_back_is_open() {
        let c = candidate("0.1.914");
        let busy = Gate::Closed { reason: "a till is open".into(), busy: true, by: By::Tills };
        assert_eq!(offer_step(Some(&c), &Gate::Open, true, None), OfferStep::Nothing);
        assert_eq!(offer_step(Some(&c), &busy, true, None), OfferStep::Nothing);
        // Not held: woken at an open gate, at most hourly for one version; a till's window is counted.
        assert_eq!(offer_step(Some(&c), &Gate::Open, false, None), OfferStep::Wake("0.1.914"));
        assert_eq!(offer_step(Some(&c), &Gate::Open, false, Some(("0.1.914", Duration::from_secs(60)))), OfferStep::Nothing);
        assert_eq!(offer_step(Some(&c), &Gate::Open, false, Some(("0.1.914", WAKE_EVERY))), OfferStep::Wake("0.1.914"));
        assert_eq!(offer_step(Some(&c), &Gate::Open, false, Some(("0.1.913", Duration::from_secs(60)))), OfferStep::Wake("0.1.914"));
        assert_eq!(offer_step(Some(&c), &busy, false, None), OfferStep::Count("0.1.914"));
        assert_eq!(offer_step(Some(&c), &Gate::closed("the clock"), false, None), OfferStep::Nothing);
        assert_eq!(offer_step(None, &Gate::Open, false, None), OfferStep::Nothing);
        // What the loop passes as held: the way back's reason, from the status it builds.
        let open = way_back_of(Some(&confirmed_with(&[1])), "0.1.913", Some(date(2026, 12, 1)));
        assert!(open_reason(&open).is_some());
        let mut settled = confirmed_with(&[1]);
        settled.settle(20, "person:goran").unwrap();
        assert!(open_reason(&way_back_of(Some(&settled), "0.1.913", Some(date(2026, 12, 1)))).is_none());
    }

    /// B46-W3 N3: the loop's look ([`held_look`]): an offer is held while a package's version waits OR
    /// the way back is open, and a missing state reports its own way back, which holds too.
    #[test]
    fn the_look_holds_the_offer_while_a_version_waits_or_the_way_back_is_open_or_the_state_is_missing() {
        let c = candidate("0.1.914");
        let today = Some(date(2026, 12, 2));
        let look = |loaded: Result<UpdateState>| held_look(Some(loaded), "0.1.913", today, Some(&c), &Gate::Open, None);
        let mut settled = confirmed_with(&[1]);
        settled.settle(20, "person:goran").unwrap();
        // Settled, nothing waiting: woken for the offer.
        assert_eq!(look(Ok(settled.clone())).step, OfferStep::Wake("0.1.914"));
        // The way back open, nothing waiting: held.
        let open = look(Ok(confirmed_with(&[1])));
        assert_eq!((open.step, open.waiting), (OfferStep::Nothing, None));
        // Settled, and a version a package installed waits for the next start: held.
        let mut waits = settled.clone();
        waits.attempting = Some(install::Attempt { version: "0.1.914".into(), from: "0.1.913".into(), at: 1, by: "package".into() });
        let waiting = look(Ok(waits));
        assert_eq!((waiting.step, waiting.waiting.as_deref()), (OfferStep::Nothing, Some("0.1.914")));
        // Missing: its own way back, held.
        let missing = look(Err(anyhow::Error::new(install::StateMissing { file: "state.json".into(), on_disk: vec!["0.1.913".into()] })));
        assert_eq!((missing.way_back["stateMissing"].as_bool(), missing.step, missing.state), (Some(true), OfferStep::Nothing, None));
        // Another error is no missing state: no way back to report (the helper it wakes refuses at its load, `held_back`).
        let unreadable = look(Err(anyhow::anyhow!("damaged")));
        assert_eq!((unreadable.way_back.is_null(), unreadable.step), (true, OfferStep::Wake("0.1.914")));
    }

    /// B46-W2 F2: a state missing on a versioned root: the status says it is held, why, and how it ends,
    /// within what global keeps of a reason, and a newer offer is deferred.
    #[test]
    fn the_status_says_a_missing_state_holds_and_how_it_ends() {
        let w = missing_way_back("0.1.913");
        let reason = open_reason(&w).unwrap();
        assert!(reason.contains("missing") && reason.contains("update settle"), "{reason}");
        assert!(reason.chars().count() <= 160);
        let (c, d) = (candidate("0.1.914"), Deferrals::default());
        let s = status_of(&Look { way_back: &w, running: "0.1.913", ..look(Some(&c), &Gate::Open, &d, None, None) });
        assert_eq!((s["state"].as_str(), s["reason"].as_str(), s["wayBack"]["stateMissing"].as_bool()), (Some("deferred"), Some(reason.as_str()), Some(true)));
    }

    #[test]
    fn the_helper_is_woken_for_each_day_not_yet_counted_while_the_way_back_is_open() {
        let s = confirmed_with(&[1, 2]);
        assert_eq!(day_to_count(Some(&s), "0.1.913", Some(date(2026, 12, 3))), Some(date(2026, 12, 3)));
        // Counted already, no clock, another version running, an attempt in flight: not woken.
        assert_eq!(day_to_count(Some(&s), "0.1.913", Some(date(2026, 12, 2))), None);
        assert_eq!(day_to_count(Some(&s), "0.1.913", None), None);
        assert_eq!(day_to_count(Some(&s), "0.1.912", Some(date(2026, 12, 3))), None);
        let watched = UpdateState { attempting: Some(install::Attempt { version: "0.1.914".into(), from: "0.1.913".into(), at: 1, by: "package".into() }), ..s.clone() };
        assert_eq!(day_to_count(Some(&watched), "0.1.913", Some(date(2026, 12, 3))), None);
        // Settled, or a state from before B46: never woken for a day.
        let mut settled = s.clone();
        settled.settle(20, "person:goran").unwrap();
        assert_eq!(day_to_count(Some(&settled), "0.1.913", Some(date(2026, 12, 3))), None);
        let old = UpdateState { current: "0.1.913".into(), last_known_good: "0.1.913".into(), ..Default::default() };
        assert_eq!(day_to_count(Some(&old), "0.1.913", Some(date(2026, 12, 3))), None);
    }

    #[test]
    fn the_status_says_until_when_the_way_back_stays_open() {
        // Confirmed today, today counted: the seventh day from today, at the earliest.
        assert_eq!(open_until(&["2026-12-01".into()], date(2026, 12, 1)), date(2026, 12, 7));
        // Two days counted, today not yet: five more, today the first of them.
        assert_eq!(open_until(&["2026-12-01".into(), "2026-12-02".into()], date(2026, 12, 4)), date(2026, 12, 8));
        let s = confirmed_with(&[1, 2, 3, 4, 5, 6]);
        let w = way_back_of(Some(&s), "0.1.913", Some(date(2026, 12, 6)));
        assert_eq!((w["confirmed"].as_bool(), w["settled"].as_bool(), w["daysCounted"].as_u64(), w["daysNeeded"].as_u64()), (Some(true), Some(false), Some(6), Some(7)));
        assert_eq!((w["to"].as_str(), w["until"].as_str()), (Some("0.1.912"), Some("2026-12-07")));
        // A newer version on offer, the gate open: deferred, never installing, nothing counted against
        // the tills, and the reason says until when, within what global keeps of it.
        let (c, d) = (candidate("0.1.914"), Deferrals::default());
        let s2 = status_of(&Look { way_back: &w, running: "0.1.913", ..look(Some(&c), &Gate::Open, &d, None, None) });
        assert_eq!((s2["state"].as_str(), s2["blockedWindows"].as_u64()), (Some("deferred"), Some(0)));
        let reason = s2["reason"].as_str().unwrap();
        assert_eq!(reason, "the way back to 0.1.912 stays open until 2026-12-07: `lgr-server update settle` ends it sooner");
        assert!(reason.chars().count() <= 160);
        assert_eq!(s2["wayBack"], w);
        assert!(!holds_night_restart(&s2));
        // Nothing on offer: up to date, and it says so all the same.
        let s3 = status_of(&Look { way_back: &w, ..look(None, &Gate::Open, &d, None, None) });
        assert_eq!((s3["state"].as_str(), s3["reason"].as_str()), (Some("up-to-date"), Some(reason)));
        // Settled: the way back says so, and a newer version installs at an open gate.
        let mut settled = s.clone();
        settled.settle(1_764_100_000, "person:goran").unwrap();
        let w = way_back_of(Some(&settled), "0.1.913", Some(date(2026, 12, 6)));
        assert_eq!((w["settled"].as_bool(), w["settledBy"].as_str(), w["settledAt"].as_str(), w["unproven"].as_bool()), (Some(true), Some("person:goran"), Some("2025-11-25T19:46:40Z"), Some(false)));
        let s4 = status_of(&Look { way_back: &w, ..look(Some(&c), &Gate::Open, &d, None, None) });
        assert_eq!(s4["state"], "installing");
        // Watched, or nothing versioned.
        let watched = install::apply(&settled, "0.1.914", &install::Plan::Attempt { from: "0.1.913".into() }, "helper");
        assert_eq!(way_back_of(Some(&watched), "0.1.914", None), serde_json::json!({ "version": "0.1.914", "confirmed": false, "settled": false }));
        assert!(way_back_of(None, "0.1.913", None).is_null());
    }

    #[test]
    fn the_next_try_is_the_next_wake_or_the_next_window() {
        let s = Settings::default();
        let closed = |busy| Gate::Closed { reason: "x".into(), busy, by: By::Other };
        // Open: an hour after the last wake, or now when none was made (it is made this look).
        assert_eq!(next_try(&Gate::Open, s, Some(23 * 60), 10_000, Some(9_000)), Some(9_000 + 3600));
        assert_eq!(next_try(&Gate::Open, s, Some(23 * 60), 20_000, Some(9_000)), Some(20_000));
        assert_eq!(next_try(&Gate::Open, s, Some(23 * 60), 10_000, None), Some(10_000));
        // Outside the window: when it opens next (21:30 → 22:00, 06:00 → 22:00), at the minute.
        assert_eq!(next_try(&closed(false), s, Some(21 * 60 + 30), 3_600 + 17, None), Some(3_600 + 30 * 60));
        assert_eq!(next_try(&closed(false), s, Some(6 * 60), 0, None), Some(16 * 3600));
        // Kept by tills inside the window, or automatic updates off: no time to give.
        assert_eq!(next_try(&closed(true), s, Some(23 * 60), 0, None), None);
        assert_eq!(next_try(&closed(false), Settings { auto: false, ..s }, Some(12 * 60), 0, None), None);
    }

    /// FR-20.12: an image is updated by its tag. Its status says what is offered and how to take it,
    /// and never "installing", which nothing in a container would ever finish.
    #[test]
    fn an_image_says_what_is_offered_and_installs_nothing() {
        let image = Elsewhere::Image("ghcr.io/roomler/lgr-server".into());
        let s = image.status("0.1.5", "1", true, Some("0.1.6"), "t");
        assert_eq!(s["state"], "image");
        assert_eq!(s["available"], "0.1.6");
        assert_eq!(s["reason"], "pull ghcr.io/roomler/lgr-server:0.1.6 and start the container from it");
        let s = image.status("0.1.5", "1", true, None, "t");
        assert_eq!(s["state"], "image");
        assert!(s["available"].is_null() && s["reason"].is_null(), "{s}");
        let s = Elsewhere::NoSystemd.status("0.1.5", "1", true, Some("0.1.6"), "t");
        assert_eq!(s["state"], "manual");
        assert!(s["reason"].as_str().unwrap().contains("no systemd"), "{s}");
    }

    /// B47 (FR-20.126, row 30): the gate reads the fifth line of the version to install: a till
    /// registered to the server and not revoked below it, or one whose desktop app is not known, or an
    /// API that cannot say, closes it as a till does (busy: it counts toward the alarm), and the reason
    /// names the till. Every till at or above the line, or no line: the gate opens.
    #[test]
    fn the_gate_holds_an_update_while_a_till_runs_below_the_desktop_app_it_needs_naming_the_till() {
        let api = serde_json::json!({ "desktopApps": [
            { "name": "Каса 3", "version": null },
            { "name": "Каса 2", "version": "0.1.9" },
            { "name": "Каса 1", "version": "0.2.1" },
        ] });
        let tills = tills_from(&api).unwrap();
        assert_eq!(tills_below(&tills, "0.2.0"), ["Каса 3 (desktop app not known)", "Каса 2 (desktop app 0.1.9)"]);
        assert!(tills_below(&tills[2..], "0.2.0").is_empty());
        // An API from before B47 names none: it cannot say.
        assert_eq!(tills_from(&serde_json::json!({ "posOpen": 0 })), None);
        let need = |below: Option<Vec<String>>| GateFacts { desktop: Some(Ok(DesktopNeed { release: "0.1.17".into(), need: "0.2.0".into(), below })), ..facts() };
        let closed = gate(&need(Some(tills_below(&tills, "0.2.0"))));
        assert_eq!(
            closed,
            Gate::Closed {
                reason: "0.1.17 needs desktop app 0.2.0 or newer, and the tills Каса 3 (desktop app not known), Каса 2 (desktop app 0.1.9) run(s) older: update the desktop app there, or revoke a till that is gone".into(),
                busy: true,
                by: By::Desktop,
            }
        );
        assert!(matches!(gate(&need(None)), Gate::Closed { busy: true, reason, by: By::Silent } if reason.contains("cannot say which desktop app each till runs")));
        assert_eq!(gate(&need(Some(vec![]))), Gate::Open);
        assert_eq!(gate(&GateFacts { desktop: None, ..facts() }), Gate::Open);
        // Each such closure counts toward the alarm, the till named in the status's reason.
        let c = candidate("0.1.17");
        let d = Deferrals { version: "0.1.17".into(), windows: (1..=7).map(|n| format!("2026-12-{n:02}")).collect(), ..Default::default() };
        assert!(matches!(offer_step(Some(&c), &closed, false, None), OfferStep::Count(v) if v == "0.1.17"));
        let st = status_of(&look(Some(&c), &closed, &d, None, None));
        assert_eq!((st["state"].as_str(), st["alarm"].as_bool(), st["blockedWindows"].as_u64()), (Some("deferred"), Some(true), Some(7)));
        assert!(st["reason"].as_str().unwrap().contains("Каса 2 (desktop app 0.1.9)"), "{st}");
        assert_eq!(named(&["a".into(), "b".into(), "c".into(), "d".into(), "e".into()]), "the tills a, b, c and 2 more");
    }

    /// B47: the status lists the steps of a version gone back from that changed what data means.
    #[test]
    fn the_status_lists_the_steps_a_version_gone_back_from_applied() {
        let api = serde_json::json!({ "misread": [
            { "id": "0030-line-totals", "description": "line totals carry VAT", "appVersion": "0.1.17" },
            { "id": "0031-x", "description": null, "appVersion": "0.1.17" },
        ] });
        assert_eq!(misread_lines(&api), ["0030-line-totals (applied by 0.1.17): line totals carry VAT", "0031-x (applied by 0.1.17)"]);
        assert!(misread_lines(&serde_json::json!({ "misread": null })).is_empty());
        assert!(misread_lines(&serde_json::json!({})).is_empty());
    }

    /// B47: the line the gate reads is the newest version on disk above the one that runs and not
    /// failed, from its signed HOME.json (the helper installs it before it asks the gate the last time),
    /// and after the helper removed it, what was kept for the same offer. A home from before B47 says
    /// none; a line kept for another offer, or for a version not newer, is not read.
    #[test]
    fn the_gate_reads_the_fifth_line_of_the_version_on_disk_and_keeps_it_for_its_offer() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        let home = |v: &str, extra: &str| {
            std::fs::create_dir_all(root.version_dir(v)).unwrap();
            std::fs::write(root.version_dir(v).join(install::MANIFEST), format!(r#"{{"name":"lgr-server","version":"{v}","target":"x","files":1,"bytes":0{extra}}}"#)).unwrap();
        };
        home("0.1.16", "");
        assert_eq!(desktop_line(&root, "0.1.16", &[], None, None), None);
        home("0.1.17", r#","oldestDesktop":"0.2.0""#);
        let line = KeptLine { version: "0.1.17".into(), need: Some("0.2.0".into()) };
        assert_eq!(desktop_line(&root, "0.1.16", &[], None, None), Some(Ok(line.clone())));
        // A failed version on disk (one a person went back from) is no version to install.
        assert_eq!(desktop_line(&root, "0.1.16", &["0.1.17".into()], None, None), None);
        home("0.1.18", "");
        assert_eq!(desktop_line(&root, "0.1.16", &[], None, None), Some(Ok(KeptLine { version: "0.1.18".into(), need: None })));
        // B47 mend 3 (F-E): a HOME.json whose lines cannot be read closes the gate as busy, naming the
        // file: not the line kept for the offer, and not none.
        home("0.1.18", r#","oldestDesktop":5"#);
        let why = desktop_line(&root, "0.1.16", &[], Some(&line), Some("0.1.18")).unwrap().unwrap_err();
        assert!(why.contains("HOME.json") && why.contains("0.1.18"), "{why}");
        let shut = gate(&GateFacts { desktop: Some(Err(why)), ..facts() });
        assert!(matches!(&shut, Gate::Closed { busy: true, reason, by: By::Other } if reason.contains("is not known") && reason.contains("HOME.json")), "{shut:?}");
        // Removed from disk: the kept line holds for its own offer only.
        std::fs::remove_dir_all(root.versions()).unwrap();
        assert_eq!(desktop_line(&root, "0.1.16", &[], Some(&line), Some("0.1.17")), Some(Ok(line.clone())));
        assert_eq!(desktop_line(&root, "0.1.16", &[], Some(&line), Some("0.1.18")), None);
        assert_eq!(desktop_line(&root, "0.1.17", &[], Some(&line), Some("0.1.17")), None);
    }

    /// B47 (row 21): the supervisor wakes the helper whenever the update state marks a watch and none
    /// runs, a minute apart at most: a way back a person asked, an attempt of the version this
    /// supervisor runs, and a way back the helper marked and has not made. Not for an attempt a package
    /// marked that waits for the service's next start, and not with nothing marked.
    #[test]
    fn the_helper_is_woken_while_a_mark_stands() {
        // B47 mend 5 (F1): the run of the supervisor that asks.
        let me = install::SupervisorRun { pid: 4100, started: Some(1_000), born: None };
        let good = UpdateState { current: "0.1.16".into(), last_known_good: "0.1.16".into(), ..Default::default() };
        assert!(!mark_wake_due(Some(&good), "0.1.16", &me, None));
        assert!(!mark_wake_due(None, "0.1.16", &me, None));
        let attempt = install::apply(&good, "0.1.17", &install::Plan::Attempt { from: "0.1.16".into() }, "helper");
        assert!(mark_wake_due(Some(&attempt), "0.1.17", &me, None));
        assert!(!mark_wake_due(Some(&attempt), "0.1.16", &me, None), "a package's attempt waits for the next start");
        assert!(!mark_wake_due(Some(&attempt), "0.1.17", &me, Some(Duration::from_secs(30))));
        assert!(mark_wake_due(Some(&attempt), "0.1.17", &me, Some(MARK_WAKE_EVERY)));
        let marked = install::rolled_back(&attempt, attempt.attempting.as_ref().unwrap(), "it did not run");
        assert!(mark_wake_due(Some(&marked), "0.1.17", &me, None), "a way back marked and not made");
        assert!(!mark_wake_due(Some(&marked), "0.1.16", &me, None), "a way back made");
        let open = install::confirmed(&attempt, attempt.attempting.as_ref().unwrap());
        let mark = install::GoingBack { left: "0.1.17".into(), to: "0.1.16".into(), at: 1, by: "person:goran".into(), reason: "r".into(), ask: None, over: None, by_restart: false };
        let back = open.going_back_marked(mark.clone());
        assert!(mark_wake_due(Some(&back), "0.1.16", &me, None) && mark_wake_due(Some(&back), "0.1.17", &me, None));
        // The status says the way back watched, then the return, loudly, and the count.
        let w = way_back_of(Some(&back), "0.1.16", None);
        assert_eq!((w["goingBack"]["left"].as_str(), w["goingBack"]["to"].as_str(), w["waysBack"].as_u64()), (Some("0.1.17"), Some("0.1.16"), Some(1)));
        let returned = back.returned_to_left(&mark, "its API exited 3 times within 10 minutes", 2);
        // B47 mend 3 (F-A): until its start is judged, the return is taken up by every run: woken while
        // the version returned to runs too (a helper ended inside the return's watch).
        assert!(mark_wake_due(Some(&returned), "0.1.17", &me, None), "the return not yet judged");
        // B47 mend (F4): the return saved and not made (the helper ended in its wait or its stop): the
        // version gone back to still runs, on no failed list, and the helper is woken to make it.
        assert!(!returned.failed.iter().any(|f| f.version == "0.1.16"));
        assert!(mark_wake_due(Some(&returned), "0.1.16", &me, None), "the return saved and not made");
        let w = way_back_of(Some(&returned), "0.1.17", None);
        assert!(w["goingBack"].is_null());
        assert!(w["returned"]["said"].as_str().unwrap().starts_with("the way back failed: 0.1.16 did not run (its API exited 3 times within 10 minutes): the server is returning to 0.1.17"), "{w}");
        assert!(w["returned"]["ran"].is_null() && w["returned"]["personNeeded"] == false);
        // Its start confirmed: nothing more to wake for while it runs; said as made.
        let ran = returned.return_judged(2, Ok(()), 3);
        assert!(!mark_wake_due(Some(&ran), "0.1.17", &me, None), "the return judged ends it");
        let w = way_back_of(Some(&ran), "0.1.17", None);
        assert!(w["returned"]["said"].as_str().unwrap().ends_with("the server returned to 0.1.17, and runs it with the fault it was left for"), "{w}");
        assert_eq!(w["returned"]["ran"], true);
        // B47 mend 3 (F-F, row 73): the return failed too: both said to have failed, a person needed,
        // and no wake while the version gone back to still runs, since a run has nothing to do.
        // B47 mend 5 (F1): judged under the supervisor that ran 0.1.17 then (`judged`), which runs on.
        let judged = install::SupervisorRun { pid: 4200, started: Some(900), born: None };
        let both = returned.return_judged(2, Err("its API exited 3 times within 10 minutes".into()), 3).return_judged_by(2, Some(judged.clone()));
        let w = way_back_of(Some(&both), "0.1.16", None);
        let said = w["returned"]["said"].as_str().unwrap();
        assert!(said.starts_with("the way back and the return both failed: 0.1.16 did not run") && said.contains("and 0.1.17, returned to, did not run either") && said.ends_with("a person must act at the machine"), "{said}");
        assert_eq!((w["returned"]["ran"].as_bool(), w["returned"]["personNeeded"].as_bool()), (Some(false), Some(true)));
        assert!(!mark_wake_due(Some(&both), "0.1.16", &me, None));
        // B47 mend 5 (F1): never by the supervisor that was judged, which runs on with its API
        // restarted forever (a crash loop that serves between its crashes, or never serves): not now,
        // not a minute or a day later. The same run told by its start within a minute counts as it.
        for since in [None, Some(MARK_WAKE_EVERY), Some(Duration::from_secs(86_400))] {
            assert!(!mark_wake_due(Some(&both), "0.1.17", &judged, since), "the supervisor judged wakes nobody");
        }
        assert!(!mark_wake_due(Some(&both), "0.1.17", &install::SupervisorRun { pid: 4200, started: Some(960), born: None }, None));
        assert!(!mark_wake_due(Some(&both), "0.1.17", &install::SupervisorRun { pid: 4200, started: None, born: None }, None), "named by the service manager alone");
        // A start after the verdict (another process; the same process id on another boot): woken, so
        // the helper watches it by the full numbers and ends the record only if it runs clean.
        assert!(mark_wake_due(Some(&both), "0.1.17", &me, None));
        assert!(mark_wake_due(Some(&both), "0.1.17", &install::SupervisorRun { pid: 4200, started: Some(5_000), born: None }, None));
        // A verdict with no supervisor running (nothing ran): any start is after it.
        let none_ran = returned.return_judged(2, Err("it has not been running for 180 seconds".into()), 3);
        assert!(mark_wake_due(Some(&none_ran), "0.1.17", &judged, None));
        // That start failed the watch too: the verdict names it, and it wakes nobody more.
        let again = both.return_failed_again(2, "its API exited 3 times within 10 minutes", 700, Some(me.clone()));
        assert!(again.return_live().is_some_and(install::Returned::person_needed));
        assert!(!mark_wake_due(Some(&again), "0.1.17", &me, None));
        // A start that ran clean ends the record: nothing is woken for after that.
        let ended = both.return_served("0.1.17", 4).expect("ran clean");
        assert!(!mark_wake_due(Some(&ended), "0.1.17", &me, None) && way_back_of(Some(&ended), "0.1.17", None)["returned"].is_null());
    }

    /// #1414 (F2): `update apply`'s switch, marked and not made, is woken for a minute apart while the
    /// service still names the version that runs; never once it names the attempt's version (its
    /// restart lost: each run would take `restart_lost`'s backup), nor when the pointer cannot be read,
    /// for a package's or the helper's own attempt, nor while a pointing fault stands. The wake loop asks it.
    #[test]
    fn update_applys_switch_not_made_is_woken_for_and_never_once_it_is_made() {
        let attempt = |by: &str| UpdateState {
            current: "0.1.18".into(),
            last_known_good: "0.1.17".into(),
            attempting: Some(crate::install::Attempt { version: "0.1.18".into(), from: "0.1.17".into(), at: 1, by: by.into() }),
            ..Default::default()
        };
        let names = |v: &'static str| move || Some(v.to_string());
        let s = attempt("operator");
        assert!(apply_wake_due(Some(&s), "0.1.17", &names("0.1.17"), None));
        assert!(apply_wake_due(Some(&s), "0.1.17", &names("0.1.17"), Some(MARK_WAKE_EVERY)));
        assert!(!apply_wake_due(Some(&s), "0.1.17", &names("0.1.17"), Some(Duration::from_secs(59))), "a minute apart");
        assert!(!apply_wake_due(Some(&s), "0.1.17", &names("0.1.18"), None), "made: its restart lost is restart_lost's");
        assert!(!apply_wake_due(Some(&s), "0.1.17", &|| None, None), "the pointer unread");
        assert!(!apply_wake_due(Some(&s), "0.1.18", &names("0.1.18"), None), "the attempt's version runs: mark_wake_due's");
        assert!(!apply_wake_due(Some(&attempt("package")), "0.1.17", &names("0.1.17"), None));
        assert!(!apply_wake_due(Some(&attempt("helper")), "0.1.17", &names("0.1.17"), None));
        let pointing = UpdateState { serving: Some(crate::install::ServingFault { pointing: Some(crate::install::Tries { times: 1, error: "denied".into(), at: 1, until: None }), ..Default::default() }), ..s.clone() };
        assert!(!apply_wake_due(Some(&pointing), "0.1.17", &names("0.1.17"), None));
        assert!(!apply_wake_due(None, "0.1.17", &names("0.1.17"), None));
        let src = include_str!("updates.rs").replace("\r\n", "\n");
        assert!(src.contains("|| apply_wake_due(state.as_ref(), &running, &|| crate::pointer::service_version(&root), since_last)"), "the wake loop asks it");
    }

    /// FR-20.150: a try called off counts its window, by day too, and says what called it off; one that ended otherwise counts the
    /// window it ended in. None of a version switched to by a restart, of another one, or of an attempt of an earlier night.
    #[test]
    fn a_window_in_which_every_try_was_called_off_counts_and_says_why() {
        let held = |what: &str, name: &str| install::Preparing {
            version: "2.0.0".into(),
            handover: true,
            why: "something was still at work after 5 s".into(),
            held: vec![install::Held { what: what.into(), name: name.into(), since: Some(90) }],
            held_at: Some(100),
            held_in: "2026-12-07".into(),
            ..Default::default()
        };
        let of = |p: &install::Preparing, last: Option<&LastAttempt>, night| called_off("2.0.0", Some(p), last, night).map(|(day, c)| (day, c.by, c.why, c.weight));
        let why = "the switch was called off: something was still at work after 5 s".to_string();
        for (what, name, by) in [("run", "backup", By::BackupRuns), ("request", "POST /api/org/:id/backup/restore/apply", By::BackupRuns), ("request", "POST /api/org/:id/backup/mail", By::Other), ("task", "import", By::Other)] {
            for night in [None, night(9)] {
                assert_eq!(of(&held(what, name), None, night), Some((date(2026, 12, 7), by, why.clone(), FAILED)), "{name}");
            }
        }
        // Not held: by the attempt, in its own window.
        let exited = install::Preparing { held: vec![], held_at: None, held_in: String::new(), tries: 1, why: "it exited".into(), ..held("run", "x") };
        let attempt = |at, words: &str| LastAttempt { at, ..LastAttempt::failed("2.0.0", words) };
        let off = "not switched to: 2.0.0 was not handed over to: it exited";
        let tonight = Night { day: date(2026, 12, 9), began: 1_000 };
        assert_eq!(of(&exited, Some(&attempt(1_000, off)), Some(tonight)), Some((date(2026, 12, 9), By::Other, "the switch was called off: it exited".into(), FAILED)));
        for (what, last, night) in [
            ("an earlier night's", Some(attempt(999, off)), Some(tonight)),
            ("another failure", Some(attempt(1_000, "global answered 503")), Some(tonight)),
            ("no attempt", None, Some(tonight)),
            ("by day", Some(attempt(1_000, off)), None),
            ("another version's", Some(LastAttempt { version: "1.9.0".into(), ..attempt(1_000, off) }), Some(tonight)),
        ] {
            assert_eq!(of(&exited, last.as_ref(), night), None, "{what}");
        }
        let by_restart = install::Preparing { handover: false, ..held("run", "backup") };
        let made = install::Preparing { switched: true, ..held("run", "backup") };
        assert_eq!((of(&by_restart, None, None), of(&made, None, None), called_off("2.0.1", Some(&held("run", "backup")), None, None)), (None, None, None));
        // FR-20.150: a try of the 9th that failed otherwise, over a state that still names the 7th's: the 9th's.
        let after = install::Preparing { held: vec![], tries: 1, why: "it exited".into(), ..held("run", "backup") };
        assert_eq!(of(&after, Some(&attempt(1_500, off)), Some(tonight)), Some((date(2026, 12, 9), By::Other, "the switch was called off: it exited".into(), FAILED)));
        // One that had run for a day when it held the try.
        let hung = install::Preparing { held_at: Some(90 + 24 * 3600), ..held("run", "backup") };
        assert_eq!(of(&hung, None, None).map(|(_, by, ..)| by), Some(By::BackupHangs));
        // An earlier night's is not said over a later one's.
        let mut d = Deferrals::default();
        for (n, why) in [(8, "later"), (7, "earlier")] {
            d.record("2.0.0", date(2026, 12, n));
            d.note("2.0.0", date(2026, 12, n), &Cause::failed(By::Other, why));
        }
        assert_eq!((d.windows.len(), d.in_the_way.map(|w| w.why)), (2, Some("later".into())));
    }

    /// FR-20.150: the loop, on an API that says whether a backup is at work. The gate stays shut while one is, and the helper is
    /// woken at the first look after it, not an hour after the wake that met it: once for each. A try that something else held
    /// waits its hour, a name with "backup" in it that the gate does not count among them.
    #[tokio::test]
    async fn a_switch_waits_for_a_backup_and_begins_once_it_ended() {
        static WOKEN: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let preparing = |p: install::Preparing| UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), preparing: Some(p), ..Default::default() }.save(&root).unwrap();
        let chosen = |handover| install::Preparing { version: "2.0.0".into(), handover, ..Default::default() };
        let held = |(what, name): (&str, &str)| install::Preparing { held: vec![install::Held { what: what.into(), name: name.into(), since: None }], held_at: Some(install::now_secs()), held_in: "2026-12-06".into(), why: "x".into(), ..chosen(true) };
        let client = crate::https::Https::with_roots(rustls::RootCertStore::empty(), Arc::new(crate::egress::Rules::through("127.0.0.1", 9, None))).unwrap();
        let registrar = Arc::new(Registrar { data: dir.path().join("data"), client, wake: tokio::sync::Notify::new() });
        let wake = |_: &std::path::Path| {
            WOKEN.fetch_add(1, Ordering::SeqCst);
            Ok(())
        };
        let u = Updates { wake, ..Updates::new(registrar, Settings::default(), (0, String::new()), Supervisor::new(Default::default()).serving(), Some(root.clone())) };
        let backups = |api: serde_json::Value| u.facts(&api, None, None).backups;
        let said = |secs: &[u64]| backups(serde_json::json!({ "backupsInWorkSecs": secs }));
        assert_eq!((said(&[70, 5]), said(&[100_000, 5]), said(&[]), backups(serde_json::json!({}))), (Some(70), Some(5), None, None), "the oldest that holds an update, by the API's status; an older API says none");
        let c = candidate("2.0.0");
        let (mut deferrals, mut last) = (Deferrals::default(), None::<(String, Instant, i64)>);
        // `ago`: how much longer ago, by the wall clock, the last wake is.
        let mut look = |backups: usize, ago: i64| {
            if let Some((.., at)) = &mut last {
                *at -= ago;
            }
            let gates = u.met(Gates::of(&GateFacts { backups: (backups > 0).then_some(60), ..facts() }, Some(Ok(()))));
            let prepared = UpdateState::load(&root).unwrap().preparing;
            let before = WOKEN.load(Ordering::SeqCst);
            u.look_at_the_offer("1.0.0", Some(date(2026, 12, 7)), Some(&c), prepared.as_ref(), &wake_gate(&gates, prepared.as_ref()), night(7), &mut deferrals, &mut last);
            (WOKEN.load(Ordering::SeqCst) - before, deferrals.windows.len())
        };
        preparing(chosen(true));
        assert_eq!([look(1, 0), look(1, 0)], [(0, 1), (0, 1)], "a backup is at work: nobody is woken, and the window is counted");
        assert_eq!([look(0, 0), look(0, 0)], [(1, 1), (0, 1)], "it ended: woken at once, and then no sooner than in an hour");
        assert_eq!([look(1, 0), look(0, 0), look(0, 0)], [(0, 1), (1, 1), (0, 1)], "another one was met since: once more");
        for of in install::BACKUPS {
            preparing(held(of));
            assert_eq!([look(0, 60), look(0, 0)], [(1, 2), (0, 2)], "{of:?} began in the drain and held the try, whose window counts");
        }
        for of in [("run", "outbox"), ("control", "/backup/room"), ("request", "POST /api/org/:id/backup/mail")] {
            preparing(held(of));
            assert_eq!([look(0, 60), look(0, 60)], [(0, 2), (0, 2)], "{of:?}: in an hour");
        }
        preparing(chosen(false));
        assert_eq!([look(1, 60), look(0, 60), look(0, 60)], [(0, 2), (1, 2), (0, 2)], "by a restart: the same");
    }

    /// FR-20.150: a backup that never ends, from 03:00 of the first night, and 28 nights of looks. It holds two windows, the second of them
    /// whole, and is said to hang; in the third the update begins, by a handover, by a restart and before a kind is chosen.
    #[tokio::test]
    async fn a_backup_that_hangs_holds_no_update_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let (u, _) = owing(dir.path(), |_| Ok(()));
        let root = Root(dir.path().join("offer"));
        let u = Updates { root: Some(root.clone()), ..u };
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let c = candidate("2.0.0");
        let kind = |handover| Some(install::Preparing { version: "2.0.0".into(), handover, ..Default::default() });
        for prepared in [kind(true), kind(false), None] {
            let (mut d, mut last, mut woken) = (Deferrals::default(), None, vec![]);
            for look in 60..28 * 96_i64 {
                let (n, minutes) = (look / 96, (22 * 60 + (look % 96) as u32 * 5) % (24 * 60));
                let day = date(2026, 12, 1) + time::Duration::days(n);
                let today = if minutes < 22 * 60 { day + time::Duration::days(1) } else { day };
                let secs = (n * 24 * 3600 + (look % 96) * 300) - 5 * 3600;
                let api = serde_json::json!({ "posOpen": 0, "fiscalInFlight": 0, "tillTurn": { "held": false }, "backupsInWorkSecs": [secs] });
                let gates = u.met(Gates::of(&u.facts(&api, Some((today, minutes)), None), Some(Ok(()))));
                let held = u.look_at_the_offer("1.0.0", Some(today), Some(&c), prepared.as_ref(), &wake_gate(&gates, prepared.as_ref()), Some(Night { day, began: 0 }), &mut d, &mut last);
                if matches!(held.step, OfferStep::Wake(_)) {
                    woken.push(n + 1);
                }
            }
            assert_eq!((woken, d.windows.len(), d.in_the_way.unwrap().by.as_str()), (vec![3], 2, "backupHangs"), "{prepared:?}");
        }
    }

    /// #1883: a server that is on from 08:00 to 23:00, and a backup that hangs anew each morning, so that none is a day old in the window. It
    /// holds two nights and is said to hang in the second; in the third the update begins, and the drain goes past it too.
    #[tokio::test]
    async fn a_backup_that_hangs_anew_each_day_holds_no_update_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let (u, _) = owing(dir.path(), |_| Ok(()));
        let root = Root(dir.path().join("offer"));
        let u = Updates { root: Some(root.clone()), ..u };
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let c = candidate("2.0.0");
        // Hung since 08:05, and begun anew at 22:20, when this one was turned on.
        for since in [8 * 60 + 5, 22 * 60 + 20] {
            for prepared in [true, false].map(|handover| install::Preparing { version: "2.0.0".into(), handover, ..Default::default() }) {
                let (mut d, mut woken, mut said) = (Deferrals::default(), vec![], vec![]);
                let _ = std::fs::remove_file(&u.deferrals_file);
                for n in 0..5_i64 {
                    let (day, mut last) = (date(2026, 12, 1) + time::Duration::days(n), None);
                    for minutes in (since.max(22 * 60)..23 * 60).step_by(5) {
                        let api = serde_json::json!({ "posOpen": 0, "fiscalInFlight": 0, "tillTurn": { "held": false }, "backupsInWorkSecs": [(minutes - since) * 60] });
                        let gates = u.met(Gates::of(&u.facts(&api, Some((day, minutes)), None), Some(Ok(()))));
                        let held = u.look_at_the_offer("1.0.0", Some(day), Some(&c), Some(&prepared), &wake_gate(&gates, Some(&prepared)), Some(Night { day, began: 0 }), &mut d, &mut last);
                        if matches!(held.step, OfferStep::Wake(_)) {
                            woken.push(n + 1);
                            // The helper asks again after its own backup.
                            assert_eq!(Gates::of(&u.facts(&api, Some((day, minutes)), None), Some(Ok(()))).restart, Gate::Open);
                            assert_eq!(Deferrals::load(&dir.path().join("data")).past_a_backup(Some(day)), Some(1800));
                        }
                    }
                    said.push(d.in_the_way.clone().unwrap().by);
                }
                assert_eq!((woken, &said[..2]), (vec![3, 4, 5], &["backupRuns".to_string(), "backupHangs".to_string()][..]), "{since} {prepared:?}");
            }
        }
        // A night that found the gate open between two that a backup held: none is said to hang, and each is waited for.
        let mut d = Deferrals::default();
        let runs = Gate::busy(By::BackupRuns, "x").cause();
        for (n, cause) in [(1, &runs), (2, &None), (3, &runs)] {
            u.count_window(&mut d, "2.0.0", date(2026, 12, n), cause.is_some(), cause.as_ref());
        }
        assert_eq!((d.nights_by_backup(Some(date(2026, 12, 4))), d.past_a_backup(Some(date(2026, 12, 4)))), (1, None));
        assert_eq!(d.past_a_backup(None), None, "nothing is gone past by day");
    }

    /// #1883: two nights that a backup held say nothing of another backup: once the version was made past the one that hung, once a night
    /// found none at work, and once one ended by itself. One of 40 minutes is then waited for, and not said to hang.
    #[tokio::test]
    async fn the_nights_a_backup_held_are_over_once_it_ended_or_the_version_was_made() {
        let dir = tempfile::tempdir().unwrap();
        let (u, _) = owing(dir.path(), |_| Ok(()));
        let root = Root(dir.path().join("offer"));
        let u = Updates { root: Some(root.clone()), ..u };
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let mut d = Deferrals::default();
        // One look at 23:00 of a day, or at noon of it: `backups` of the API whose process is `pid`. The helper woken, and what is said.
        let mut look = |running: &str, offer: Option<&str>, day: u8, hour: u32, (pid, backups): (u64, &[u64])| {
            let (today, c) = (date(2026, 12, day), offer.map(candidate));
            let night = (hour == 23).then_some(Night { day: today, began: 0 });
            let api = serde_json::json!({ "pid": pid, "posOpen": 0, "fiscalInFlight": 0, "tillTurn": { "held": false }, "backupsInWorkSecs": backups });
            let gates = u.met(Gates::of(&u.facts(&api, Some((today, hour * 60)), None), Some(Ok(()))));
            let held = u.look_at_the_offer(running, Some(today), c.as_ref(), None, &wake_gate(&gates, None), night, &mut d, &mut None);
            (matches!(held.step, OfferStep::Wake(_)), d.by_backup.len(), d.in_the_way.as_ref().map(|w| w.by.clone()).unwrap_or_default())
        };
        let said = |woken: bool, nights: usize, by: &str| (woken, nights, by.to_string());
        type Look<'a> = &'a mut dyn FnMut(&str, Option<&str>, u8, u32, (u64, &[u64])) -> (bool, usize, String);
        let two = |look: Look<'_>, v: &str, day: u8| {
            assert_eq!(look("1.0.0", Some(v), day, 23, (1, &[2400])), said(false, 1, "backupRuns"));
            // The server was off between: another process, whose backup hangs anew. No end of the first.
            assert_eq!(look("1.0.0", Some(v), day + 1, 12, (2, &[])).1, 1);
            assert_eq!(look("1.0.0", Some(v), day + 1, 23, (2, &[2400])), said(false, 2, "backupHangs"));
        };
        // Made in the third night, past the backup, whose nights the helper's own looks still need.
        two(&mut look, "2.0.0", 1);
        assert_eq!(look("1.0.0", Some("2.0.0"), 3, 23, (3, &[2400])), said(true, 2, "backupHangs"));
        assert_eq!(look("2.0.0", None, 4, 12, (4, &[2400])).1, 0, "made");
        assert_eq!(look("2.0.0", Some("3.0.0"), 5, 23, (4, &[2400])), said(false, 1, "backupRuns"), "the next version waits for it");
        assert_eq!(look("2.0.0", Some("3.0.0"), 6, 12, (4, &[])).1, 0, "ended");
        // A night that finds the gate open and none at work, though the version is not made in it.
        two(&mut look, "4.0.0", 6);
        assert!(look("1.0.0", Some("4.0.0"), 8, 23, (5, &[])).0);
        assert_eq!(look("1.0.0", Some("4.0.0"), 9, 23, (6, &[2400])), said(false, 1, "backupRuns"));
        assert_eq!(look("1.0.0", None, 10, 12, (6, &[])).1, 0, "ended");
        // One that takes 40 minutes each night: it ended by itself, so it is long and does not hang. The window stays shut by it, and says why.
        for day in 10..15 {
            assert_eq!(look("1.0.0", Some("5.0.0"), day, 23, (7, &[2400])), said(false, 1, "backupRuns"), "{day}");
            assert_eq!(look("1.0.0", Some("5.0.0"), day + 1, 12, (7, &[])).1, 0, "{day}");
        }
        assert_eq!(Deferrals::load(&dir.path().join("data")), d);
    }

    /// FR-20.156 (#1911): a backup that hangs and dies with its API did not end, though the next API is given the same process id. One
    /// that the same API is done with did; so did one where the start of the API cannot be read, as before.
    #[tokio::test]
    async fn a_backup_that_died_with_its_api_did_not_end_though_the_next_api_has_its_process_id() {
        static BORN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = tempfile::tempdir().unwrap();
        let (u, _) = owing(dir.path(), |_| Ok(()));
        let root = Root(dir.path().join("offer"));
        let u = Updates { root: Some(root.clone()), born: |_| Some(BORN.load(Ordering::SeqCst)).filter(|&at| at > 0), ..u };
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let c = candidate("2.0.0");
        let mut d = Deferrals::default();
        let mut look = |day: u8, hour: u32, born: u64, backups: &[u64]| {
            BORN.store(born, Ordering::SeqCst);
            let night = (hour == 23).then_some(Night { day: date(2026, 12, day), began: 0 });
            let api = serde_json::json!({ "pid": 4711, "posOpen": 0, "fiscalInFlight": 0, "tillTurn": { "held": false }, "backupsInWorkSecs": backups });
            let gates = u.met(Gates::of(&u.facts(&api, Some((date(2026, 12, day), hour * 60)), None), Some(Ok(()))));
            let held = u.look_at_the_offer("1.0.0", Some(date(2026, 12, day)), Some(&c), None, &wake_gate(&gates, None), night, &mut d, &mut None);
            (matches!(held.step, OfferStep::Wake(_)), d.by_backup.len())
        };
        assert_eq!(look(1, 23, 1, &[2400]), (false, 1));
        assert_eq!(look(2, 12, 2, &[]).1, 1, "gone with its API");
        assert_eq!(look(2, 23, 2, &[2400]), (false, 2));
        assert_eq!(look(3, 12, 3, &[]).1, 2, "and again");
        assert_eq!(look(3, 23, 3, &[2400]), (true, 2), "not waited for a third whole night");
        assert_eq!(look(4, 12, 3, &[]).1, 0, "the same API is done with it");
        assert_eq!(look(5, 23, 0, &[2400]), (false, 1));
        assert_eq!(look(6, 12, 4, &[]).1, 0, "a start that cannot be read: by the id alone");
    }

    /// #1883: a try that ended since the backup folder does not answer: that night is over for the version, its window counts and names the
    /// folder, and the next night tries again. So for the restart that follows a handover.
    #[tokio::test]
    async fn a_folder_that_does_not_answer_ends_the_night_and_is_named() {
        static WOKEN: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = tempfile::tempdir().unwrap();
        let (u, owed) = owing(dir.path(), |_| {
            WOKEN.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let root = Root(dir.path().join("offer"));
        let u = Updates { root: Some(root.clone()), ..u };
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let why = r"not switched to: no backup was taken first: the backup did not complete: shop: the backup folder does not answer: \\nas\lgr. Turn on";
        let now = install::now_secs();
        let tried = |why: &str| LastAttempt { at: now - 7200, ..LastAttempt::failed("2.0.0", why) }.save(&root).unwrap();
        let tonight = Some(Night { day: date(2026, 12, 7), began: now - 10_000 });
        let the_next = Some(Night { day: date(2026, 12, 8), began: now - 60 });
        let c = candidate("2.0.0");
        let mut d = Deferrals::default();
        let mut offer = |night| {
            let before = WOKEN.load(Ordering::SeqCst);
            // Woken two hours ago: any other failure is tried again by now.
            let mut last = Some(("2.0.0".to_string(), Instant::now().checked_sub(Duration::from_secs(7300)).unwrap(), now - 7300));
            u.look_at_the_offer("1.0.0", Some(date(2026, 12, 8)), Some(&c), None, &Gate::Open, night, &mut d, &mut last);
            (WOKEN.load(Ordering::SeqCst) - before, d.windows.len(), d.in_the_way.clone().map(|w| w.by))
        };
        tried("no backup: the disk is full");
        assert_eq!(offer(tonight), (1, 0, None));
        tried(why);
        assert_eq!(offer(tonight), (0, 1, Some("backupFolder".into())));
        assert_eq!(offer(the_next).0, 1, "the next night");

        let mut d = Deferrals::default();
        let mut follows = |night| {
            let (before, mut last) = (WOKEN.load(Ordering::SeqCst), None);
            u.look_for_the_restart(&owed, &clean(), (&both(Gate::Open), night), &mut d, &mut last, "now");
            (WOKEN.load(Ordering::SeqCst) - before, d.windows.len(), d.in_the_way.clone().map(|w| w.by))
        };
        assert_eq!(follows(tonight), (0, 1, Some("backupFolder".into())));
        assert_eq!(follows(the_next).0, 1);
        assert_eq!(next_night(Settings::default(), 23 * 60, 1_000_000_020), 1_000_000_020 + 23 * 3600);
    }

    /// FR-20.150: the restart that follows a handover: a wake that a backup met is made again at the first look after it.
    #[tokio::test]
    async fn the_restart_that_follows_waits_for_a_backup_and_no_hour_longer() {
        static WOKEN: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = tempfile::tempdir().unwrap();
        let (u, owed) = owing(dir.path(), |_| {
            WOKEN.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let (mut d, mut last) = (Deferrals::default(), None);
        let mut look = |backups: Option<u64>| {
            let before = WOKEN.load(Ordering::SeqCst);
            let gates = u.met(Gates::of(&GateFacts { backups, ..facts() }, Some(Ok(()))));
            u.look_for_the_restart(&owed, &clean(), (&gates, night(7)), &mut d, &mut last, "now");
            WOKEN.load(Ordering::SeqCst) - before
        };
        assert_eq!([Some(60), None, None, Some(60), Some(60), None, None].map(&mut look), [0, 1, 0, 0, 0, 1, 0]);
    }

    /// FR-20.150: a clock that was a year ahead for one night, then set right: what it was said to be in the way of is said no more,
    /// though the update state still names that night.
    #[tokio::test]
    async fn a_reason_of_a_day_that_is_still_to_come_is_not_the_one_said() {
        let dir = tempfile::tempdir().unwrap();
        let (u, _) = owing(dir.path(), |_| Ok(()));
        let root = Root(dir.path().join("offer"));
        let u = Updates { root: Some(root.clone()), ..u };
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let ahead = install::Preparing { version: "2.0.0".into(), handover: true, why: "ahead".into(), held: vec![install::Held { what: "run".into(), name: "outbox".into(), since: None }], held_at: Some(1), held_in: "2027-12-07".into(), ..Default::default() };
        let (mut d, mut last, c) = (Deferrals::default(), None, candidate("2.0.0"));
        let mut look = |today: time::Date, gate: &Gate| {
            u.look_at_the_offer("1.0.0", Some(today), Some(&c), Some(&ahead), gate, Some(Night { day: today, began: 0 }), &mut d, &mut last);
            d.in_the_way.clone().map(|w| w.why)
        };
        assert_eq!(look(date(2027, 12, 7), &Gate::Open).as_deref(), Some("the switch was called off: ahead"));
        assert_eq!(look(date(2026, 12, 8), &Gate::busy(By::Tills, "1 POS session(s) open")).as_deref(), Some("1 POS session(s) open"));
    }

    /// B52: each look goes by the version whose API serves at that look, and an offer read before a handover to that very
    /// version is an offer no more.
    #[tokio::test(start_paused = true)]
    async fn an_offer_ends_once_its_version_was_handed_over_to() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        let client = crate::https::Https::with_roots(rustls::RootCertStore::empty(), Arc::new(crate::egress::Rules::through("127.0.0.1", 9, None))).unwrap();
        let registrar = Arc::new(Registrar { data: dir.path().join("data"), client, wake: tokio::sync::Notify::new() });
        let sup = Arc::new(Supervisor::new(Default::default()));
        sup.set_home("1.0.0".into(), Some(root.clone()));
        // Off: no look asks global, and no helper is woken.
        let settings = Settings { auto: false, ..Settings::default() };
        for elsewhere in [None, Some(Elsewhere::NoSystemd)] {
            let dir = dir.path().join(if elsewhere.is_some() { "elsewhere" } else { "here" });
            sup.serving().started(crate::serving::Api::double("1.0.0", "nowhere".into(), "secret".into()));
            let u = Arc::new(Updates::new(registrar.clone(), settings, (0, String::new()), sup.serving(), Some(root.clone())));
            let task = tokio::spawn(u.clone().run_from(sup.clone(), elsewhere, Some(Candidate { version: "2.0.0".into(), supto_waiting: None })));
            let said = || {
                let s = u.status.lock().unwrap().clone();
                [s["running"].clone(), s["supto"].clone(), s["available"].clone()]
            };
            tokio::time::sleep(Duration::from_secs(90)).await;
            assert_eq!(said(), ["1.0.0".into(), crate::supto::this_build().into(), serde_json::json!("2.0.0")]);
            sup.serving().double_handed_over(&dir, "2.0.0", "9.9.9");
            tokio::time::sleep(TICK).await;
            assert_eq!(said(), [serde_json::json!("2.0.0"), "9.9.9".into(), serde_json::Value::Null]);
            task.abort();
            sup.serving().forget();
        }
    }

    /// B47 mend (F6): the wake is spawned by the supervisor's own start, in the block that starts the
    /// API, and not by the automatic updates (`Updates::run`), which start only with the HTTPS client,
    /// the boot nonce and valid update settings: a way back is made and watched with none of them.
    #[test]
    fn the_wake_starts_with_the_supervisor_whatever_the_update_settings() {
        let indent = |src: &str, needle: &str| {
            let at = src.find(needle).unwrap_or_else(|| panic!("{needle} is not in main.rs"));
            let line = &src[src[..at].rfind('\n').map_or(0, |i| i + 1)..at];
            line.len() - line.trim_start().len()
        };
        let main = include_str!("main.rs");
        assert_eq!(indent(main, "updates::spawn_wake("), indent(main, "sup.add(api);"), "in the block that starts the API, in no branch of the update settings");
        // B47 mend 3 (F-B): before the database's bootstrap, which loops while mongod does not come up.
        let wake = main.find("updates::spawn_wake(").unwrap();
        assert!(wake < main.find("mongod::bootstrap(").unwrap() && wake < main.find("sup.add(api);").unwrap(), "spawned before the database");
        let src = include_str!("updates.rs");
        let run = &src[src.find("pub async fn run(self: Arc<Self>").unwrap()..src.find("mod tests {").unwrap()];
        assert!(!run.contains("wake_while_marked("), "Updates::run does not start the wake");
    }
}
