//! The night restart (gjovanov/lgr#370): a library the server runs on was replaced, and the server
//! restarts itself in its maintenance window, so the fix takes effect without a restart in the
//! middle of a sale.
//!
//! On Ubuntu, unattended-upgrades installs security updates every morning, and needrestart restarts
//! every service still running the replaced code. The .deb tells it never to restart this one
//! (`/etc/needrestart/conf.d/lgr-server.conf`), so the supervisor looks for itself:
//! - **What:** an executable mapping of a deleted file under `/usr`, `/lib` or `/lib64` (dpkg renames
//!   a new library over the old one), in the supervisor or any process under it: the API, mongod,
//!   Chrome. The server's own `/opt/lgr-server` tree never changes under a running version, and data
//!   files (the locale archive, fonts) are not code.
//! - **When:** inside `UPDATE_WINDOW` (22:00–06:00 by default, the machine's own clock and zone), with
//!   no till session open, no fiscal command in flight and no till in its turn (#1287, 15 minutes at
//!   most from its install) by the API's own account (the update gate's rule), and no background task running (B44, [`tasks_counted`]: one that held a whole window is
//!   not counted in the next), not while the update helper watches a switch to the version that runs
//!   or an update installs, and once a night at most.
//! - **How:** with no privilege, because the unit runs as `lgr`, which may not ask systemd for a
//!   restart. The children stop exactly as a service stop stops them (the API finishes a receipt in
//!   flight), and the supervisor re-executes ITSELF, in place: `/proc/self/exe`, the version that
//!   runs. The main PID stays, so systemd sees no restart and the update helper's crash count
//!   (`NRestarts`, #369) never moves.
//!   - ⚠ Never `current`. A version a package switched to runs from the service's next START, where
//!     the update helper (pulled in by the unit's `Wants=`) watches it; re-executed into, it would
//!     run unwatched.
//! - `NIGHT_RESTART=off` (`config/api.env`) turns it off. The status still says what waits.
//! - **Seven nights kept out by open tills raise an alarm** (#373), the update gate's count and rule:
//!   a till, a fiscal command or an API that cannot say counts its night once; a night something else
//!   held it counts nothing. A WARN on the seventh, and `blockedNights`/`alarm` in the status, the
//!   status page and the health frame. A shop that never closes its tills otherwise runs replaced
//!   libraries for good, and nothing says so.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use crate::updates::TillTurn;
use std::collections::BTreeMap;

/// What `run_supervisor_blocking` returns when the supervisor stopped to start again in place.
/// Never an exit code (it is negative): the caller re-executes ([`run_or_reexec`]).
pub const REEXEC: i32 = -2;

/// Where the libraries a security update replaces live.
pub const SYSTEM_LIBRARIES: [&str; 3] = ["/usr/", "/lib/", "/lib64/"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    /// `NIGHT_RESTART`, on unless the operator turned it off.
    pub enabled: bool,
    /// `UPDATE_WINDOW`: minutes since local midnight, [start, end), wrapping when end <= start.
    pub window: (u32, u32),
}

impl Settings {
    pub fn from_operator(operator: &BTreeMap<String, String>) -> anyhow::Result<Self> {
        let enabled = match operator.get("NIGHT_RESTART").map(|v| v.trim().to_ascii_lowercase()) {
            None => true,
            Some(v) if ["on", "true", "1", "yes", ""].contains(&v.as_str()) => true,
            Some(v) if ["off", "false", "0", "no"].contains(&v.as_str()) => false,
            Some(v) => anyhow::bail!("NIGHT_RESTART={v} is neither on nor off"),
        };
        Ok(Self { enabled, window: crate::updates::window_from_operator(operator)? })
    }
}

/// `22:00-06:00`.
pub fn window_text((start, end): (u32, u32)) -> String {
    format!("{:02}:{:02}-{:02}:{:02}", start / 60, start % 60, end / 60, end % 60)
}

/// The libraries one process's `/proc/<pid>/maps` shows replaced: executable mappings of a deleted
/// file under one of `prefixes`. Sorted, each once.
pub fn stale_in_maps(maps: &str, prefixes: &[&str]) -> Vec<String> {
    let mut found: Vec<String> = maps
        .lines()
        .filter_map(|line| {
            // address, perms, offset, device, inode, then the path, which may hold spaces.
            let mut rest = line;
            let mut fields = [""; 5];
            for field in fields.iter_mut() {
                rest = rest.trim_start();
                let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
                *field = &rest[..end];
                rest = &rest[end..];
            }
            let path = rest.trim_start().strip_suffix(" (deleted)")?;
            (fields[1].contains('x') && prefixes.iter().any(|p| path.starts_with(p))).then(|| path.to_string())
        })
        .collect();
    found.sort();
    found.dedup();
    found
}

/// `(pid, ppid)` from a `/proc/<pid>/stat` line. The command name may hold spaces and parentheses:
/// it ends at the LAST `)`.
pub fn parse_stat(stat: &str) -> Option<(u32, u32)> {
    let pid = stat[..stat.find(" (")?].trim().parse().ok()?;
    let mut after = stat[stat.rfind(')')? + 1..].split_whitespace();
    let _state = after.next()?;
    Some((pid, after.next()?.parse().ok()?))
}

/// `root` and every process under it, from every process's `(pid, ppid)`.
pub fn descendants(processes: &[(u32, u32)], root: u32) -> Vec<u32> {
    let mut tree = vec![root];
    let mut next = 0;
    while next < tree.len() {
        let parent = tree[next];
        for &(pid, ppid) in processes {
            if ppid == parent && !tree.contains(&pid) {
                tree.push(pid);
            }
        }
        next += 1;
    }
    tree
}

/// What a look decides.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Nothing was replaced.
    Nothing,
    /// Something was, and the restart waits: why, for the status.
    Wait(String),
    /// It waits for a till: a POS session open, a fiscal command in flight, or an API that cannot say
    /// whether either is. Those nights count toward the alarm ([`Blocked`]).
    Busy(String),
    /// Now: stop the children and start again in place.
    Restart,
    /// FR-20.146 (row 62): now, and never in place, which would start this home's API over the one handed over to: the update
    /// helper is asked for the restart that follows, through the service and from the pointer. Asked once a night.
    AskTheHelper,
}

/// FR-20.146: what a server owes whose API is of another version than itself (`restart_that_follows.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Follows {
    /// The restart that follows, which the helper makes.
    Owed,
    /// And automatic updates are off, so nothing makes it.
    Off,
}

/// Nights blocked by open tills before the alarm: the update gate's count (FR-20.20), so one shop's
/// habit raises both alarms alike.
pub const ALARM_NIGHTS: usize = crate::updates::ALARM_WINDOWS;

/// The nights open tills kept the restart out, while replaced libraries wait (#373 left a shop that
/// never closes its tills with no restart and nothing saying so). A count and the last night only:
/// bounded however long it goes on.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Blocked {
    nights: usize,
    last: Option<String>,
}

impl Blocked {
    /// What one look decided on the night it is (`tonight`). True on the night that raises the alarm.
    /// Nothing replaced any more clears it.
    pub fn note(&mut self, decision: &Decision, tonight: Option<&str>) -> bool {
        match (decision, tonight) {
            (Decision::Nothing, _) => {
                *self = Self::default();
                false
            }
            (Decision::Busy(_), Some(night)) if self.last.as_deref() != Some(night) => {
                self.nights += 1;
                self.last = Some(night.to_string());
                self.nights == ALARM_NIGHTS
            }
            _ => false,
        }
    }

    pub fn nights(&self) -> usize {
        self.nights
    }

    pub fn alarm(&self) -> bool {
        self.nights >= ALARM_NIGHTS
    }
}

/// What a look knows.
pub struct Facts<'a> {
    pub settings: Settings,
    /// The replaced libraries.
    pub stale: &'a [String],
    /// The night the window is in now (the date it began), if it is open.
    pub tonight: Option<&'a str>,
    /// The night the last restart for libraries was taken in.
    pub last_night: Option<&'a str>,
    /// The version the update helper watches (`attempting`), if any.
    pub watching: Option<&'a str>,
    /// The version this service runs, when the supervisor knows it: its API's (B52).
    pub runs: Option<&'a str>,
    /// The restart that follows a handover, once it may be made; None before that too, while the version is `watching`.
    pub follows: Option<Follows>,
    /// The update gate opened tonight: the helper's switch restarts the service anyway.
    pub update_installing: bool,
    /// `/proc/self/exe` was removed: there is nothing to re-execute.
    pub binary_gone: bool,
    /// By the API's own account; `None` when it cannot say.
    pub pos_open: Option<u64>,
    pub fiscal_in_flight: Option<u64>,
    /// #1287: whether a till holds its turn (`tillTurn`), as the update's gate asks it.
    pub till_turn: Option<TillTurn>,
    /// B44: how long each background task the API runs has run (`backgroundTaskSecs`), and how long
    /// tonight's window has been open ([`window_open_secs`]).
    pub background_task_secs: &'a [u64],
    pub window_open_secs: u64,
}

/// B44: how long the window that began on `night` has been open at the local `date` and `minutes`.
pub fn window_open_secs(date: time::Date, minutes: u32, night: time::Date, (start, _): (u32, u32)) -> u64 {
    let days = u64::try_from((date - night).whole_days()).unwrap_or(0);
    (days * 1440 + u64::from(minutes)).saturating_sub(u64::from(start)) * 60
}

/// B44: the background tasks that keep the restart out tonight. A task that has run since before the
/// last window opened held a whole window, and is not counted in the next: a task that hangs, or one
/// that never ends, must not keep the libraries out for good.
///
/// Judged by its age alone, so this reads the design's row 60 as the coordinator ruled (2026-12-18):
/// "a task running since before the last window opened is left out". A task begun in the afternoon
/// before last night's window counts as one that held that window, even if it began after the
/// window had closed; nothing remembers which windows a task saw.
pub fn tasks_counted(task_secs: &[u64], window_open_secs: u64) -> usize {
    task_secs.iter().filter(|&&secs| !held_a_window(secs, window_open_secs)).count()
}

/// Whether what has run for `secs` began before the window before did: it held the whole of that one, and holds no other. One
/// measure for a task, for a backup (FR-20.150) and for what a handover's drain leaves out.
pub fn held_a_window(secs: u64, window_open_secs: u64) -> bool {
    secs >= window_open_secs + 24 * 3600
}

/// B44: tonight's window by the local `date` and `minutes`: the night it began on, and how long it
/// has been open ([`window_open_secs`]); `None` outside it. What the gate is given as `window_open_secs`.
pub fn night_of(date: time::Date, minutes: u32, window: (u32, u32)) -> Option<(time::Date, u64)> {
    crate::updates::window_day(date, minutes, window).map(|night| (night, window_open_secs(date, minutes, night, window)))
}

/// What the API's own `/status` says for the gate: its tills open (`posOpen`), its fiscal commands
/// in flight (`fiscalInFlight`), a till in its turn (`tillTurn`), each `None` where it does not say, and how long each of its
/// background tasks has run (`backgroundTaskSecs`, B44; none from an API that does not say them).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ApiFacts {
    pub pos_open: Option<u64>,
    pub fiscal_in_flight: Option<u64>,
    pub till_turn: Option<TillTurn>,
    pub background_task_secs: Vec<u64>,
}

/// [`ApiFacts`] out of the API's `/status` body; an unreadable body says nothing.
pub fn api_facts_from(body: &str) -> ApiFacts {
    let v: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    ApiFacts {
        pos_open: v["posOpen"].as_u64(),
        fiscal_in_flight: v["fiscalInFlight"].as_u64(),
        till_turn: crate::updates::till_turn_from(&v),
        background_task_secs: v["backgroundTaskSecs"].as_array().into_iter().flatten().filter_map(|s| s.as_u64()).collect(),
    }
}

pub fn decide(f: &Facts) -> Decision {
    if f.stale.is_empty() {
        return Decision::Nothing;
    }
    let wait = |why: &str| Decision::Wait(why.to_string());
    if !f.settings.enabled {
        return wait("NIGHT_RESTART=off: restart the service to run the new libraries");
    }
    let Some(tonight) = f.tonight else {
        return Decision::Wait(format!("waits for the maintenance window, {}", window_text(f.settings.window)));
    };
    if f.last_night == Some(tonight) {
        if f.follows.is_some() {
            return wait("the update helper was asked for the restart of the server tonight already: waits for the next night");
        }
        return wait("restarted for libraries tonight already: waits for the next night");
    }
    // #1062: only the version that runs is watched. One a package installed while the service runs
    // the version before is not, until the service's next start: that version restarts in place for
    // its libraries as on any night (it is what starts again), and the new one goes on waiting.
    if f.follows == Some(Follows::Off) {
        return wait("waits for the last step of the update, a restart of the server, and automatic updates are off (UPDATE_AUTO=off): restart it at a quiet moment");
    }
    if let Some(v) = f.watching.filter(|_| f.follows.is_none()) {
        if f.runs.is_none_or(|r| r == v) {
            return Decision::Wait(format!("waits while the update helper watches the switch to {v}"));
        }
    }
    if f.update_installing {
        return wait("waits: an update installs tonight, and its restart runs the new libraries");
    }
    // The restart that follows is that next start.
    if f.binary_gone && f.follows.is_none() {
        return wait("waits: the running version's files were removed, so the service's next start runs the new libraries");
    }
    let busy = |why: &str| Decision::Busy(why.to_string());
    match f.pos_open {
        None => return busy("waits: the API cannot say whether a till is open"),
        Some(n) if n > 0 => return Decision::Busy(format!("waits: {n} POS session(s) open")),
        _ => {}
    }
    match f.fiscal_in_flight {
        None => return busy("waits: the API cannot say whether a fiscal command is in flight"),
        Some(n) if n > 0 => return busy("waits: a fiscal command is in flight"),
        _ => {}
    }
    // #1287: a till in its turn, as the gate of the server's own update asks it: its install would come
    // back to a server that is away, and its check find the server changed under it.
    match f.till_turn {
        None => return busy("waits: the API cannot say whether a till holds its turn"),
        Some(t) if t.holds() => return busy("waits: a till is updating in its turn"),
        _ => {}
    }
    // B44: a background task in mid-run, an import's commit or a backup, which a stop would cut.
    // Not a till: it keeps the night out, and counts nothing toward the alarm.
    match tasks_counted(f.background_task_secs, f.window_open_secs) {
        0 if f.follows.is_some() => Decision::AskTheHelper,
        0 => Decision::Restart,
        n => Decision::Wait(format!("waits: {n} background task(s) running")),
    }
}

/// The last restart for libraries (`state/night-restart.json`), written before it is taken: once a
/// night, whatever the next start finds.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Last {
    /// The night it was taken in: the date the window began.
    pub night: String,
    /// RFC 3339, UTC.
    pub at: String,
    pub libraries: Vec<String>,
}

/// Run the supervisor (`run`), and when it stopped to start again in place, re-execute it. Returns
/// the code to exit with otherwise.
pub fn run_or_reexec(mut run: impl FnMut() -> i32) -> i32 {
    loop {
        let code = run();
        if code != REEXEC {
            return code;
        }
        #[cfg(target_os = "linux")]
        {
            let e = linux::reexec();
            // Only if exec failed: the supervisor starts again in this process instead. Its children
            // are fresh; it keeps its own old libraries until the service's next start.
            tracing::error!(error = %e, "the supervisor could not re-execute itself: it starts again in this process");
        }
    }
}

/// What `lgr-server status` prints of it, while something waits. On Windows (its `activeHours`) that is the
/// machine, for Windows to restart it: no library of the server's was replaced, and no till keeps it out.
pub fn status_line(night: &serde_json::Value) -> Option<String> {
    if night["pending"].as_bool() != Some(true) {
        return None;
    }
    let waiting = night["waiting"].as_str().unwrap_or("looking again shortly");
    let nights = night["blockedNights"].as_u64().unwrap_or(0);
    let alarm = night["alarm"].as_bool() == Some(true);
    if night.get("activeHours").is_some() {
        let alarm = if alarm { format!("  ALARM: for {nights} nights") } else { String::new() };
        return Some(format!("  restart  {waiting}{alarm}"));
    }
    let libraries: Vec<&str> = night["libraries"].as_array().into_iter().flatten().filter_map(|l| l.as_str()).map(|l| l.rsplit('/').next().unwrap_or(l)).collect();
    let alarm = if alarm { format!("  ALARM: kept out by open tills through {nights} nights") } else { String::new() };
    Some(format!("  restart  pending: {} replaced; {waiting}{alarm}", libraries.join(", ")))
}

#[cfg(target_os = "linux")]
pub use linux::run;
/// FR-20.130: on Windows the machine restarts, never the server (`night_restart_windows.rs`).
#[cfg(windows)]
pub use crate::night_restart_windows::run;

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::install::{Root, UpdateState};
    use crate::supervisor::Supervisor;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    /// The first look, once the children have started, and every one after it.
    const FIRST_LOOK: Duration = Duration::from_secs(2 * 60);
    const EVERY: Duration = Duration::from_secs(10 * 60);

    /// What a look found: the replaced libraries, and the processes still running them.
    #[derive(Debug, Default, Clone, PartialEq, Eq)]
    pub struct Found {
        pub libraries: Vec<String>,
        pub processes: Vec<String>,
    }

    /// The replaced libraries `root` and every process under it still run.
    pub fn scan(root: u32, prefixes: &[&str]) -> Found {
        let mut all = vec![];
        if let Ok(dir) = std::fs::read_dir("/proc") {
            for entry in dir.flatten() {
                if !entry.file_name().to_str().is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
                    continue;
                }
                if let Some(p) = std::fs::read_to_string(entry.path().join("stat")).ok().as_deref().and_then(parse_stat) {
                    all.push(p);
                }
            }
        }
        let mut found = Found::default();
        for pid in descendants(&all, root) {
            // Ended meanwhile, or not this account's to read (Chrome's sandbox): skipped.
            let Ok(maps) = std::fs::read_to_string(format!("/proc/{pid}/maps")) else { continue };
            let stale = stale_in_maps(&maps, prefixes);
            if stale.is_empty() {
                continue;
            }
            let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).map(|c| c.trim().to_string()).unwrap_or_else(|_| pid.to_string());
            found.processes.push(name);
            found.libraries.extend(stale);
        }
        for list in [&mut found.libraries, &mut found.processes] {
            list.sort();
            list.dedup();
        }
        found
    }

    /// `/proc/self/exe` names a file that was removed.
    pub fn binary_gone() -> bool {
        std::fs::read_link("/proc/self/exe").is_ok_and(|p| p.to_string_lossy().ends_with(" (deleted)"))
    }

    /// Every descriptor from `first` up, close-on-exec. Rust and tokio open theirs that way already
    /// (the listeners, the control socket); this is for whatever a library opened, so nothing this
    /// process held is still held by the one it becomes.
    pub fn mark_cloexec_from(first: i32) {
        let Ok(dir) = std::fs::read_dir("/proc/self/fd") else { return };
        let fds: Vec<i32> = dir.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).filter(|&fd| fd >= first).collect();
        for fd in fds {
            // SAFETY: fcntl on a descriptor number. One that closed since (the directory's own)
            // answers EBADF, which is ignored.
            unsafe {
                let flags = libc::fcntl(fd, libc::F_GETFD);
                if flags >= 0 && flags & libc::FD_CLOEXEC == 0 {
                    libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
                }
            }
        }
    }

    /// Become a fresh supervisor: the binary that runs (`/proc/self/exe`, never `current`), with the
    /// same arguments and environment, as the same process. Returns only if exec failed.
    pub fn reexec() -> std::io::Error {
        use std::os::unix::process::CommandExt;
        mark_cloexec_from(3);
        let mut args = std::env::args_os();
        let argv0 = args.next().unwrap_or_else(|| "lgr-server".into());
        std::process::Command::new("/proc/self/exe").arg0(argv0).args(args).exec()
    }

    fn now() -> String {
        time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
    }

    fn read_last(file: &Path) -> Option<Last> {
        std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok())
    }

    /// The API's tills and fiscal commands, by its own account; `None` when it cannot say in 2 s. B44:
    /// and how long each of its background tasks has run (none from an API that cannot say, which
    /// the tills keep out already).
    async fn api_facts(api: Option<(PathBuf, String)>) -> ApiFacts {
        let Some((socket, secret)) = api else { return ApiFacts::default() };
        match crate::control::call(&socket, &secret, "GET", "/status", Duration::from_secs(2)).await {
            Ok((200, body)) => api_facts_from(&body),
            _ => ApiFacts::default(),
        }
    }

    /// Look every ten minutes for as long as the supervisor runs, keep the status current, and when
    /// it is time, record the restart and ask the supervisor to start again in place.
    pub async fn run(sup: Arc<Supervisor>, settings: Settings, root: Option<Root>, file: PathBuf) {
        let status = sup.night_restart_status();
        let mut last = read_last(&file);
        let mut since: Option<String> = None;
        let mut seen: Vec<String> = vec![];
        let mut blocked = Blocked::default();
        tokio::time::sleep(FIRST_LOOK).await;
        loop {
            let me = std::process::id();
            let found = tokio::task::spawn_blocking(move || scan(me, &SYSTEM_LIBRARIES)).await.unwrap_or_default();
            let at = now();
            if found.libraries != seen {
                if found.libraries.is_empty() {
                    since = None;
                } else {
                    since.get_or_insert_with(|| at.clone());
                    tracing::warn!(
                        libraries = ?found.libraries,
                        processes = ?found.processes,
                        window = %window_text(settings.window),
                        "libraries this server runs on were replaced: it restarts itself in its maintenance window"
                    );
                }
                seen = found.libraries.clone();
            }
            let night = crate::updates::local_now().and_then(|(date, minutes)| night_of(date, minutes, settings.window));
            let tonight = night.map(|(d, _)| d.to_string());
            // The API is asked only when its answer can matter.
            let api = match (&tonight, found.libraries.is_empty()) {
                (Some(_), false) => api_facts(sup.api_control()).await,
                _ => ApiFacts::default(),
            };
            let said = sup.status();
            // FR-20.146: the restart that follows, asked of the helper instead, once the version ran its clean minutes.
            let state = root.as_ref().and_then(|r| UpdateState::load(r).ok());
            let alone = crate::supervisor::process_api_watch().lock().unwrap_or_else(|p| p.into_inner()).watches_alone();
            let owed = crate::restart_that_follows::owed(state.as_ref(), &sup.serving().home(), &sup.serving().version());
            let follows = owed.filter(|_| alone).map(|_| if sup.updates_by_itself() { Follows::Owed } else { Follows::Off });
            // B52 (row 86): while another version's API serves, handed over to, none is made in place, whatever the state
            // says: it would start this home's own API again. Read as a switch that is watched, which waits for the
            // service's next start.
            let watching = crate::serving::handed_over_to(&said)
                .map(str::to_string)
                .or_else(|| state.and_then(|s| s.attempting).map(|a| a.version));
            let runs = Some(sup.serving().version()).filter(|v| !v.is_empty());
            let decision = decide(&Facts {
                settings,
                stale: &found.libraries,
                tonight: tonight.as_deref(),
                last_night: last.as_ref().map(|l| l.night.as_str()),
                follows,
                watching: watching.as_deref(),
                runs: runs.as_deref(),
                // #952: an update that fails every night (`failing`) never holds it.
                update_installing: crate::updates::holds_night_restart(&said["update"]),
                binary_gone: binary_gone(),
                pos_open: api.pos_open,
                fiscal_in_flight: api.fiscal_in_flight,
                till_turn: api.till_turn,
                background_task_secs: &api.background_task_secs,
                window_open_secs: night.map_or(0, |(_, secs)| secs),
            });
            if blocked.note(&decision, tonight.as_deref()) {
                tracing::warn!(
                    nights = ALARM_NIGHTS,
                    libraries = ?found.libraries,
                    since = since.as_deref().unwrap_or("?"),
                    "open tills have kept the night restart out for {ALARM_NIGHTS} nights, so the replaced libraries still run: close every till one night, or restart the service at a quiet moment"
                );
            }
            *status.lock().unwrap_or_else(|p| p.into_inner()) = serde_json::json!({
                "enabled": settings.enabled,
                "window": window_text(settings.window),
                "pending": !found.libraries.is_empty(),
                "libraries": found.libraries,
                "processes": found.processes,
                "since": since,
                "waiting": match &decision {
                    Decision::Wait(why) | Decision::Busy(why) => Some(why.as_str()),
                    Decision::Restart => Some("restarting now"),
                    Decision::AskTheHelper => Some("the update helper is asked for the restart of the server"),
                    Decision::Nothing => None,
                },
                // #373: the nights a till kept it out, and the alarm after ALARM_NIGHTS of them.
                "blockedNights": blocked.nights(),
                "alarm": blocked.alarm(),
                "last": last,
                "checkedAt": at,
            });
            if matches!(decision, Decision::Restart | Decision::AskTheHelper) {
                let record = Last { night: tonight.unwrap_or_default(), at, libraries: found.libraries.clone() };
                // Recorded first, so a restart that finds the same libraries again cannot repeat tonight.
                let recorded = serde_json::to_vec_pretty(&record).map_err(anyhow::Error::from).and_then(|bytes| crate::config::write_durable(&file, &bytes, 0o644));
                match recorded {
                    Err(e) => tracing::error!(error = %format!("{e:#}"), file = %file.display(), "the night restart could not be recorded, so it is not taken"),
                    Ok(()) if decision == Decision::AskTheHelper => {
                        tracing::warn!(libraries = ?record.libraries, "libraries this server runs on were replaced, and the version handed over to waits for its restart: waking the update helper, whose restart runs both");
                        if let Err(e) = crate::pointer::wake_helper(file.parent().and_then(Path::parent).unwrap_or(&file)) {
                            tracing::error!(error = %format!("{e:#}"), "the update helper could not be woken: asked again the next night");
                        }
                        last = Some(record);
                    }
                    Ok(()) => {
                        tracing::warn!(
                            libraries = ?record.libraries,
                            processes = ?found.processes,
                            "restarting in place for the replaced libraries: the children stop as on a service stop, and the supervisor starts again as the same process"
                        );
                        sup.request_reexec();
                        return;
                    }
                }
            }
            tokio::time::sleep(EVERY).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_status_command_prints_of_it() {
        assert_eq!(status_line(&serde_json::json!({ "pending": false })), None);
        let linux = serde_json::json!({ "pending": true, "libraries": ["/usr/lib/libssl.so.3"], "waiting": "waits", "blockedNights": 7, "alarm": true });
        assert_eq!(status_line(&linux).as_deref(), Some("  restart  pending: libssl.so.3 replaced; waits  ALARM: kept out by open tills through 7 nights"));
        let windows = serde_json::json!({ "pending": true, "libraries": [], "waiting": "waits for Windows", "blockedNights": 7, "alarm": true, "activeHours": null });
        assert_eq!(status_line(&windows).as_deref(), Some("  restart  waits for Windows  ALARM: for 7 nights"));
    }

    fn op(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn stale_libraries_are_deleted_code_under_the_system_trees() {
        let maps = "\
55d0c0a00000-55d0c0a28000 r--p 00000000 08:01 1311                       /opt/lgr-server/versions/0.1.4/mongod/bin/mongod
55d0c0a28000-55d0c3a28000 r-xp 00028000 08:01 1311                       /opt/lgr-server/versions/0.1.4/mongod/bin/mongod (deleted)
7f2c3a000000-7f2c3a028000 r--p 00000000 08:01 1835153                    /usr/lib/x86_64-linux-gnu/libssl.so.3 (deleted)
7f2c3a028000-7f2c3a1c2000 r-xp 00028000 08:01 1835153                    /usr/lib/x86_64-linux-gnu/libssl.so.3 (deleted)
7f2c3a1c2000-7f2c3a21a000 r--p 001c2000 08:01 1835153                    /usr/lib/x86_64-linux-gnu/libssl.so.3 (deleted)
7f2c3b028000-7f2c3b1c2000 r-xp 00028000 08:01 1835160                    /usr/lib/x86_64-linux-gnu/libc.so.6
7f2c3c000000-7f2c3c100000 r--p 00000000 08:01 1835170                    /usr/lib/locale/locale-archive (deleted)
7f2c3d000000-7f2c3d001000 r-xp 00000000 00:01 2048                       /memfd:jit (deleted)
7f2c3e000000-7f2c3e001000 rw-s 00000000 00:19 4096                       /dev/shm/x (deleted)
7f2c3f028000-7f2c3f1c2000 r-xp 00028000 08:01 1835199                    /lib64/ld-linux-x86-64.so.2 (deleted)
7f2c40028000-7f2c401c2000 r-xp 00028000 08:01 1835200                    /usr/lib/x86_64-linux-gnu/odd name.so (deleted)
7f2c41000000-7f2c41021000 rw-p 00000000 00:00 0                          [heap]
7ffd12345000-7ffd12347000 r-xp 00000000 00:00 0                          [vdso]
7f2c42000000-7f2c42001000 ---p 00000000 00:00 0
";
        assert_eq!(
            stale_in_maps(maps, &SYSTEM_LIBRARIES),
            vec!["/lib64/ld-linux-x86-64.so.2", "/usr/lib/x86_64-linux-gnu/libssl.so.3", "/usr/lib/x86_64-linux-gnu/odd name.so"],
            "code only (not the locale archive), each library once, never the server's own tree, memfd or shm"
        );
        assert!(stale_in_maps("", &SYSTEM_LIBRARIES).is_empty());
        assert!(stale_in_maps("garbage\n\n   \n", &SYSTEM_LIBRARIES).is_empty());
    }

    #[test]
    fn a_stat_line_is_read_past_any_command_name() {
        assert_eq!(parse_stat("1234 (bun) S 1 1234 1234 0 -1 4194560 2337"), Some((1234, 1)));
        assert_eq!(parse_stat("77 (my (odd) name) R 76 77 77 0"), Some((77, 76)));
        assert_eq!(parse_stat("88 (a) b) S 5 88"), Some((88, 5)), "a command name ending in ') ' is still read to its last ')'");
        assert_eq!(parse_stat("not a stat line"), None);
        assert_eq!(parse_stat("12 (x)"), None);
    }

    #[test]
    fn the_server_is_its_supervisor_and_everything_under_it() {
        let all = [(1, 0), (100, 1), (101, 100), (102, 100), (103, 101), (200, 1), (201, 200), (300, 103)];
        let mut tree = descendants(&all, 100);
        tree.sort();
        assert_eq!(tree, vec![100, 101, 102, 103, 300], "children and grandchildren (Chrome under the API), never a neighbour");
        assert_eq!(descendants(&[], 42), vec![42]);
    }

    #[test]
    fn settings_reuse_the_update_window_and_refuse_nonsense() {
        assert_eq!(Settings::from_operator(&op(&[])).unwrap(), Settings { enabled: true, window: (22 * 60, 6 * 60) });
        assert_eq!(
            Settings::from_operator(&op(&[("NIGHT_RESTART", "off"), ("UPDATE_WINDOW", "01:30-04:00")])).unwrap(),
            Settings { enabled: false, window: (90, 240) }
        );
        assert!(Settings::from_operator(&op(&[("NIGHT_RESTART", " On ")])).unwrap().enabled);
        assert!(Settings::from_operator(&op(&[("NIGHT_RESTART", "sometimes")])).is_err());
        assert!(Settings::from_operator(&op(&[("UPDATE_WINDOW", "22:00")])).is_err());
        assert_eq!(window_text((22 * 60, 6 * 60)), "22:00-06:00");
        assert_eq!(window_text((90, 1439)), "01:30-23:59");
    }

    fn facts(stale: &[String]) -> Facts<'_> {
        Facts {
            settings: Settings { enabled: true, window: (22 * 60, 6 * 60) },
            stale,
            tonight: Some("2026-10-29"),
            last_night: Some("2026-10-28"),
            watching: None,
            runs: Some("0.1.4"),
            follows: None,
            update_installing: false,
            binary_gone: false,
            pos_open: Some(0),
            fiscal_in_flight: Some(0),
            till_turn: Some(TillTurn { held: false, install_secs_ago: None }),
            background_task_secs: &[],
            window_open_secs: 3600,
        }
    }

    #[test]
    fn it_restarts_only_at_night_with_every_till_closed_and_once() {
        let libs = vec!["/usr/lib/x86_64-linux-gnu/libssl.so.3".to_string()];
        assert_eq!(decide(&facts(&libs)), Decision::Restart);
        assert_eq!(decide(&facts(&[])), Decision::Nothing, "nothing replaced, nothing to do, whatever the hour");
        // #1062: a package installed 0.1.5 and the service still runs 0.1.4. Nothing watches 0.1.5
        // until the service's next start, and 0.1.4 restarts in place for its libraries meanwhile.
        assert_eq!(decide(&Facts { watching: Some("0.1.5"), ..facts(&libs) }), Decision::Restart);
        match decide(&Facts { watching: Some("0.1.5"), pos_open: Some(1), ..facts(&libs) }) {
            Decision::Busy(w) => assert!(w.contains("1 POS session(s) open"), "{w:?}"),
            other => panic!("{other:?}: a till keeps it out whatever waits for a restart"),
        }
        let waits = [
            (Facts { settings: Settings { enabled: false, window: (22 * 60, 6 * 60) }, ..facts(&libs) }, "NIGHT_RESTART=off"),
            (Facts { tonight: None, ..facts(&libs) }, "maintenance window, 22:00-06:00"),
            (Facts { last_night: Some("2026-10-29"), ..facts(&libs) }, "tonight already"),
            (Facts { watching: Some("0.1.5"), runs: Some("0.1.5"), ..facts(&libs) }, "watches the switch to 0.1.5"),
            (Facts { watching: Some("0.1.5"), runs: None, ..facts(&libs) }, "watches the switch to 0.1.5"),
            (Facts { update_installing: true, ..facts(&libs) }, "an update installs tonight"),
            (Facts { binary_gone: true, ..facts(&libs) }, "files were removed"),
        ];
        for (f, why) in waits {
            match decide(&f) {
                Decision::Wait(w) => assert!(w.contains(why), "{w:?} should say {why:?}"),
                other => panic!("{other:?} where it should wait: {why}"),
            }
        }
        // A till's wait, which counts toward the alarm.
        let busy = [
            (Facts { pos_open: Some(2), ..facts(&libs) }, "2 POS session(s) open"),
            (Facts { pos_open: None, ..facts(&libs) }, "cannot say whether a till is open"),
            (Facts { fiscal_in_flight: Some(1), ..facts(&libs) }, "a fiscal command is in flight"),
            (Facts { fiscal_in_flight: None, ..facts(&libs) }, "cannot say whether a fiscal command"),
            (Facts { till_turn: Some(TillTurn { held: true, install_secs_ago: None }), ..facts(&libs) }, "a till is updating in its turn"),
            (Facts { till_turn: Some(TillTurn { held: true, install_secs_ago: Some(899) }), ..facts(&libs) }, "a till is updating in its turn"),
            (Facts { till_turn: None, ..facts(&libs) }, "cannot say whether a till holds its turn"),
        ];
        // #1287: 15 minutes from its install at most, as the update's gate.
        let long_ago = Facts { till_turn: Some(TillTurn { held: true, install_secs_ago: Some(900) }), ..facts(&libs) };
        assert_eq!(decide(&long_ago), Decision::Restart);
        assert_eq!(
            api_facts_from(r#"{"tillTurn":{"held":true,"installSince":null,"installSecsAgo":61}}"#).till_turn,
            Some(TillTurn { held: true, install_secs_ago: Some(61) })
        );
        assert_eq!(api_facts_from(r#"{"posOpen":0,"tillTurn":null}"#).till_turn, None, "an API that cannot say");
        for (f, why) in busy {
            match decide(&f) {
                Decision::Busy(w) => assert!(w.contains(why), "{w:?} should say {why:?}"),
                other => panic!("{other:?} where a till should keep it out: {why}"),
            }
        }
    }

    /// FR-20.146 (row 62): while the restart that follows a handover is owed, none is made in place: the helper is asked at the
    /// same gate, once a night, its old files gone or not; and nobody is, where automatic updates are off.
    #[test]
    fn after_a_handover_the_helper_is_asked_and_nothing_restarts_in_place() {
        let libs = vec!["/usr/lib/x86_64-linux-gnu/libssl.so.3".to_string()];
        let handed = || Facts { watching: Some("0.1.5"), runs: Some("0.1.5"), follows: Some(Follows::Owed), ..facts(&libs) };
        assert_eq!(decide(&handed()), Decision::AskTheHelper);
        assert_eq!(decide(&Facts { binary_gone: true, ..handed() }), Decision::AskTheHelper);
        let turn = |install_secs_ago| Some(TillTurn { held: true, install_secs_ago });
        assert_eq!(decide(&Facts { till_turn: turn(Some(900)), ..handed() }), Decision::AskTheHelper);
        for busy in [Facts { till_turn: turn(Some(899)), ..handed() }, Facts { till_turn: turn(None), ..handed() }, Facts { pos_open: Some(1), ..handed() }, Facts { fiscal_in_flight: Some(1), ..handed() }] {
            assert!(matches!(decide(&busy), Decision::Busy(_)), "{:?}", decide(&busy));
        }
        for (f, why) in [
            (Facts { last_night: Some("2026-10-29"), ..handed() }, "asked for the restart of the server tonight already"),
            (Facts { follows: Some(Follows::Off), ..handed() }, "UPDATE_AUTO=off"),
            (Facts { background_task_secs: &[60], ..handed() }, "background task"),
            (Facts { tonight: None, ..handed() }, "maintenance window"),
            // Not clean yet, or failed.
            (Facts { follows: None, ..handed() }, "watches the switch to 0.1.5"),
        ] {
            assert!(matches!(decide(&f), Decision::Wait(w) if w.contains(why)), "{why}: {:?}", decide(&f));
        }
    }

    /// B44: the restart's gate stays shut while a background task runs (an import's commit, a backup,
    /// which a stop would cut), and a task that held a whole window, running since before the last
    /// window opened, is not counted in the next. Not a till: no night of the alarm.
    #[test]
    fn the_gate_is_shut_while_a_task_runs_and_one_that_held_a_whole_window_is_left_out() {
        let libs = vec!["/usr/lib/x86_64-linux-gnu/libssl.so.3".to_string()];
        // Tonight's window opened an hour ago: a task of ten minutes, or one begun before last night's
        // window and ended in it, keeps it shut.
        for secs in [600, 3600 + 24 * 3600 - 1] {
            match decide(&Facts { background_task_secs: &[secs], ..facts(&libs) }) {
                Decision::Wait(w) => assert!(w.contains("1 background task(s) running"), "{w:?}"),
                other => panic!("{other:?}: a task of {secs} s keeps the restart out"),
            }
        }
        // Running since before last night's window opened: it held the whole of it, and is left out.
        assert_eq!(decide(&Facts { background_task_secs: &[3600 + 24 * 3600], ..facts(&libs) }), Decision::Restart);
        match decide(&Facts { background_task_secs: &[90_000, 30, 100_000], ..facts(&libs) }) {
            Decision::Wait(w) => assert!(w.contains("1 background task(s) running"), "only the new one counts: {w:?}"),
            other => panic!("{other:?}"),
        }
        // A task keeps the night out without counting toward the alarm.
        let mut b = Blocked::default();
        assert!(!b.note(&decide(&Facts { background_task_secs: &[600], ..facts(&libs) }), Some("2026-10-29")));
        assert_eq!(b.nights(), 0);
        // How long the window has been open: over midnight, and on the night it began.
        let d = |day: u8| time::Date::from_calendar_date(2026, time::Month::October, day).unwrap();
        let w = (22 * 60, 6 * 60);
        assert_eq!(window_open_secs(d(29), 22 * 60 + 30, d(29), w), 30 * 60);
        assert_eq!(window_open_secs(d(30), 60, d(29), w), 3 * 3600);
        assert_eq!(window_open_secs(d(29), 90, d(29), (60, 240)), 30 * 60);
    }

    /// B44 (the fresh review's 5c): the gate reads the API's own words, `backgroundTaskSecs` among
    /// them, and is given how long tonight's window has been open. A key spelt otherwise says nothing.
    #[test]
    fn the_gate_reads_the_apis_background_tasks_and_the_windows_age() {
        let said = api_facts_from(r#"{"ok":true,"posOpen":0,"fiscalInFlight":0,"backgroundTasks":2,"backgroundTaskSecs":[4000,30]}"#);
        assert_eq!(said, ApiFacts { pos_open: Some(0), fiscal_in_flight: Some(0), till_turn: None, background_task_secs: vec![4000, 30] });
        assert!(api_facts_from(r#"{"posOpen":0,"fiscalInFlight":0,"backgroundTasksSecs":[30]}"#).background_task_secs.is_empty(), "another key is not the API's");
        assert_eq!(api_facts_from("not json"), ApiFacts::default());
        assert_eq!(api_facts_from(r#"{"posOpen":1}"#), ApiFacts { pos_open: Some(1), ..ApiFacts::default() }, "an API from before B44 says no tasks");
        let libs = vec!["/usr/lib/x86_64-linux-gnu/libssl.so.3".to_string()];
        assert!(matches!(decide(&Facts { background_task_secs: &said.background_task_secs, ..facts(&libs) }), Decision::Wait(_)));
        // Tonight's window and its age, as `run` gives them to the gate.
        let d = |day: u8| time::Date::from_calendar_date(2026, time::Month::October, day).unwrap();
        let w = (22 * 60, 6 * 60);
        assert_eq!(night_of(d(30), 2 * 60, w), Some((d(29), 4 * 3600)));
        assert_eq!(night_of(d(29), 23 * 60, w), Some((d(29), 3600)));
        assert_eq!(night_of(d(29), 12 * 60, w), None, "outside the window");
    }

    #[test]
    fn seven_nights_kept_out_by_tills_raise_the_alarm_once() {
        let till = Decision::Busy("waits: 1 POS session(s) open".into());
        let mut b = Blocked::default();
        for (i, night) in ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06"].iter().enumerate() {
            // Every ten minutes of a night counts once.
            for _ in 0..3 {
                assert!(!b.note(&till, Some(night)));
            }
            assert_eq!((b.nights(), b.alarm()), (i + 1, false));
        }
        // A night something else held it (the helper watching a switch) neither counts nor clears.
        assert!(!b.note(&Decision::Wait("waits while the update helper watches the switch to 0.1.6".into()), Some("2026-10-07")));
        // The day between two nights: no window, nothing counted.
        assert!(!b.note(&Decision::Wait("waits for the maintenance window, 22:00-06:00".into()), None));
        assert!(b.note(&till, Some("2026-10-08")), "the seventh night raises it");
        assert!(!b.note(&till, Some("2026-10-08")), "once");
        assert!(!b.note(&till, Some("2026-10-09")), "and not again on the eighth");
        assert_eq!((b.nights(), b.alarm()), (8, true));
        // Restarted (or the libraries were put back): nothing waits, nothing counts.
        assert!(!b.note(&Decision::Nothing, Some("2026-10-10")));
        assert_eq!((b.nights(), b.alarm()), (0, false));
        assert_eq!(ALARM_NIGHTS, 7, "the update gate's count");
    }

    #[test]
    fn a_code_other_than_reexec_is_returned_as_it_is() {
        let mut runs = 0;
        assert_eq!(
            run_or_reexec(|| {
                runs += 1;
                crate::backoff::EXIT_CONFIG
            }),
            crate::backoff::EXIT_CONFIG
        );
        assert_eq!(runs, 1);
    }

    #[test]
    fn the_package_tells_needrestart_never_to_restart_the_server() {
        let nfpm = include_str!("../packaging/nfpm.yaml").replace("\r\n", "\n");
        assert!(
            nfpm.contains(
                "  - src: packages/server/packaging/linux/needrestart.conf\n    dst: /etc/needrestart/conf.d/lgr-server.conf\n    type: config|noreplace\n"
            ),
            "the .deb carries the override, as a conffile"
        );
        let conf = include_str!("../packaging/linux/needrestart.conf");
        assert!(conf.lines().any(|l| l == "$nrconf{override_rc}{qr(^lgr-server)} = 0;"));
    }

    /// needrestart reads a conf.d file by `eval`, and matches every unit against each `override_rc`
    /// key as a pattern. Run that on the file, where there is a Perl (CI's Linux runners).
    #[test]
    fn needrestart_reads_the_override_as_meant() {
        const NEEDRESTART: &str = r#"
            my %nrconf;
            my $cfg = do { local $/; <STDIN> };
            eval $cfg;
            die "Error parsing: $@" if ($@);
            sub restarts {
                my $unit = shift;
                foreach my $re (keys %{$nrconf{override_rc}}) {
                    next unless ($unit =~ /$re/);
                    return $nrconf{override_rc}->{$re};
                }
                return 1;
            }
            die "lgr-server.service would be restarted\n" if restarts("lgr-server.service");
            die "lgr-server-update.service would be restarted\n" if restarts("lgr-server-update.service");
            die "postgresql.service would not be restarted\n" unless restarts("postgresql.service");
            die "my-lgr-server.service would not be restarted\n" unless restarts("my-lgr-server.service");
            print "ok\n";
        "#;
        use std::io::Write;
        let child = std::process::Command::new("perl")
            .args(["-e", NEEDRESTART])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn();
        let Ok(mut child) = child else {
            eprintln!("no perl here: skipped");
            return;
        };
        child.stdin.take().unwrap().write_all(include_bytes!("../packaging/linux/needrestart.conf")).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "ok");
    }

    #[cfg(target_os = "linux")]
    mod on_linux {
        use super::super::linux::*;

        /// The kernel's own account: a file mapped executable and then deleted reads ` (deleted)` in
        /// `/proc/self/maps`, and the scan finds it under this process.
        #[test]
        fn a_deleted_executable_mapping_is_found_in_this_process() {
            // Beside the test binary: a file system that allows executable mappings (/tmp may not).
            let dir = tempfile::tempdir_in(std::env::current_exe().unwrap().parent().unwrap()).unwrap();
            let lib = dir.path().join("libstale.so");
            std::fs::write(&lib, vec![0u8; 4096]).unwrap();
            let file = std::fs::File::open(&lib).unwrap();
            // SAFETY: a private, read-only and executable mapping of a 4 KiB file this test owns,
            // unmapped below and never touched.
            let mapped = unsafe {
                use std::os::fd::AsRawFd;
                libc::mmap(std::ptr::null_mut(), 4096, libc::PROT_READ | libc::PROT_EXEC, libc::MAP_PRIVATE, file.as_raw_fd(), 0)
            };
            assert_ne!(mapped, libc::MAP_FAILED, "{}", std::io::Error::last_os_error());
            drop(file);
            let prefix = format!("{}/", dir.path().display());
            assert!(scan(std::process::id(), &[&prefix]).libraries.is_empty(), "not replaced yet");
            std::fs::remove_file(&lib).unwrap();
            let found = scan(std::process::id(), &[&prefix]);
            // SAFETY: the mapping made above.
            unsafe { libc::munmap(mapped, 4096) };
            assert_eq!(found.libraries, vec![lib.display().to_string()]);
            // Another test's child, forked and not yet exec'd, may show the mapping too: only this
            // process is certain to.
            let me = std::fs::read_to_string("/proc/self/comm").unwrap().trim().to_string();
            assert!(found.processes.contains(&me), "{me} in {:?}", found.processes);
            assert!(!binary_gone(), "the test binary is where it was");
        }

        /// The real thing, in a child: a process that re-executes itself is the same process (PID),
        /// running the same binary again with the same arguments and its environment.
        #[test]
        fn a_reexec_is_the_same_process_starting_again() {
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "night_restart::tests::on_linux::child_reexecs", "--ignored", "--nocapture", "--test-threads=1"])
                .env("LGR_SERVER_TEST_REEXEC", "1")
                .output()
                .unwrap();
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            assert!(out.status.success(), "{text}{}", String::from_utf8_lossy(&out.stderr));
            // The harness prints `test <name> ... ` before a test's own output, on the same line.
            let pid = |stage: &str| text.lines().find_map(|l| l.split(&format!("reexec-{stage} pid=")).nth(1).map(|p| p.trim().to_string()));
            assert!(pid("before").is_some() && pid("after").is_some(), "{text}");
            assert_eq!(pid("before"), pid("after"), "the same process");
        }

        #[test]
        #[ignore = "the child of the re-exec test, not a test"]
        fn child_reexecs() {
            use std::io::Write;
            match std::env::var("LGR_SERVER_TEST_REEXEC").as_deref() {
                Ok("1") => {
                    // What the next image reads: it was re-executed with this process's environment.
                    std::env::set_var("LGR_SERVER_TEST_REEXEC", "2");
                    println!("reexec-before pid={}", std::process::id());
                    std::io::stdout().flush().unwrap();
                    let e = reexec();
                    panic!("exec failed: {e}");
                }
                Ok("2") => println!("reexec-after pid={}", std::process::id()),
                _ => {}
            }
        }

        #[test]
        fn an_inherited_descriptor_is_closed_on_exec() {
            let path = std::ffi::CString::new("/proc/self/stat").unwrap();
            // SAFETY: open and close a descriptor this test owns, without O_CLOEXEC on purpose
            // (Rust's own files always have it).
            let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY) };
            assert!(fd >= 0);
            assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFD) } & libc::FD_CLOEXEC, 0);
            mark_cloexec_from(fd);
            assert_ne!(unsafe { libc::fcntl(fd, libc::F_GETFD) } & libc::FD_CLOEXEC, 0);
            unsafe { libc::close(fd) };
        }
    }
}
